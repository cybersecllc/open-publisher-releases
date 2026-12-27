import { expect, test, type Page } from "@playwright/test";

import { openEditor, openExportDialog } from "./helpers";

/**
 * The Export dialog fits the window it is opened in (#585).
 *
 * On a 1366×768 laptop the dialog used to be one tall column: a 448px-wide box that scrolled its
 * own content, so `Export` and `Package for print shop (.zip)` sat 182px below the box's bottom
 * edge — measured at y=887..913 in a 768px window, hidden with no indication they existed. The
 * 2-column layout (#592) fixed that, but nothing measured it: every export spec asserts on form
 * state or on downloaded bytes, so a control added to either column could push the footer out of
 * view with the whole suite still green. These specs assert the layout contract directly — no page
 * overflow, no dialog scrolling past its own box, and every action button fully on screen and
 * hit-testable — with the tallest form the dialog can be put into.
 *
 * `toBeInViewport({ ratio: 1 })` is the assertion that matters: Playwright's default ratio is
 * "any part visible", which would pass on the very clipping bug this file exists for.
 */

/** A viewport that is short enough to have caused the original bug, and one shorter still. */
const LAPTOP = { width: 1366, height: 768 } as const;
const PETITE = { width: 1024, height: 600 } as const;

/**
 * The tallest the dialog can get: the cards preset turns on the N-up arrangement controls (Layout,
 * Rows, Columns) and all three print marks at once, and a 5-page document keeps the sheet preview
 * and the summary line long. Any control added to the left column makes this case taller, so it
 * stays a valid stress case.
 */
async function openTallestExportForm(page: Page): Promise<void> {
  await openEditor(page, "?pages=5");
  await openExportDialog(page);
  await page.getByTestId("export-preset").selectOption("cards");
  await page.getByTestId("export-crop").check();
  await page.getByTestId("export-registration").check();
  // Bleed follows registration marks, and the preview re-renders for the imposed sheet.
  await expect(page.getByTestId("export-bleed")).toBeChecked();
  await expect(page.getByTestId("export-cols")).toBeVisible();
}

/** How far the page scrolls past the viewport: 0 means the dialog did not grow the document. */
async function pageOverflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
}

/**
 * How far the dialog scrolls past its own box: 0 means nothing is clipped by `overflow-hidden`, so
 * the pinned footer is the footer the user sees rather than the top of a taller column.
 */
async function dialogOverflow(page: Page): Promise<number> {
  return page.getByTestId("export-dialog").evaluate((el) => el.scrollHeight - el.clientHeight);
}

/** Whether the element's own centre point is the topmost thing there — i.e. not covered. */
async function isHitTestable(page: Page, testId: string): Promise<boolean> {
  const box = await page.getByTestId(testId).boundingBox();
  if (box === null) return false;
  return page.evaluate(
    ({ x, y, id }) => {
      const target = document.querySelector(`[data-testid="${id}"]`);
      const hit = document.elementFromPoint(x, y);
      return target !== null && hit !== null && target.contains(hit);
    },
    { x: box.x + box.width / 2, y: box.y + box.height / 2, id: testId },
  );
}

/**
 * The acceptance criteria of #585, in one place: the dialog and the three action buttons are all
 * inside the viewport, and the dialog scrolls internally instead of pushing the page down.
 */
async function expectDialogFits(page: Page): Promise<void> {
  await expect(page.getByTestId("export-dialog")).toBeInViewport({ ratio: 1 });
  expect(await pageOverflow(page), "the dialog must not grow the document").toBe(0);
  expect(await dialogOverflow(page), "the dialog must not clip its own content").toBe(0);

  for (const testId of ["export-cancel", "export-package", "export-submit"] as const) {
    const button = page.getByTestId(testId);
    await expect(button, `${testId} must be fully on screen`).toBeInViewport({ ratio: 1 });
    expect(await isHitTestable(page, testId), `${testId} must not be covered`).toBe(true);
  }
}

test("at 1366x768 the tallest export form fits, action buttons included", async ({ page }) => {
  await page.setViewportSize({ ...LAPTOP });
  await openTallestExportForm(page);

  // The dialog is the height of the window minus its own 1rem gutter, and the buttons are ready to
  // click rather than merely rendered: Export is enabled because the form is valid.
  await expect(page.getByTestId("export-submit")).toBeEnabled();
  await expect(page.getByTestId("export-package")).toBeEnabled();
  await expectDialogFits(page);
});

test("at 1024x600 the footer stays on screen and the panels scroll instead", async ({ page }) => {
  await page.setViewportSize({ ...PETITE });
  await openTallestExportForm(page);

  // This is shorter than any laptop, so the left column is taller than the space it has: the
  // contract is that it scrolls inside the dialog (and the footer stays put), never that the
  // document grows and the buttons leave the viewport.
  await expect(page.getByTestId("export-submit")).toBeEnabled();
  await expectDialogFits(page);

  // The left panel really is the thing that scrolls here, so the case is a stress case and not a
  // vacuous one. Found by behaviour rather than by class name: the nearest ancestor of the preset
  // control that is a scroll container and actually overflows. Asserting on `overflow-y-auto` would
  // pin a Tailwind class the way the export specs deliberately do not.
  const scrollsInside = await page.getByTestId("export-preset").evaluate((el) => {
    for (let node = el.parentElement; node !== null; node = node.parentElement) {
      const overflowY = getComputedStyle(node).overflowY;
      const scrolls = overflowY === "auto" || overflowY === "scroll";
      if (scrolls && node.scrollHeight > node.clientHeight + 1) return true;
      if (node.getAttribute("role") === "dialog") return false;
    }
    return false;
  });
  expect(scrollsInside).toBe(true);
});
