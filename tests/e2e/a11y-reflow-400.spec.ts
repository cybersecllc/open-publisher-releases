import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, FONT_READY_CEILING_MS, openEditor, pageCanvas } from "./helpers";

/**
 * WCAG 2.1 SC 1.4.10 (Reflow) at 400% zoom (#732), asserted in a real browser.
 *
 * `docs/ACCESSIBILITY.md` §8 recorded browser zoom to 400% as not run: the 200% case in
 * `a11y-browser-zoom.spec.ts` covers WCAG 1.4.4 (Resize text), but nothing showed that the shell
 * survives the narrow geometry 400% zoom produces. SC 1.4.10 asks that content reflow to a
 * 320 CSS-pixel-wide viewport — the CSS pixel geometry of a 1280x720 window at 400% zoom — without
 * two-dimensional scrolling. A 320x180 CSS-pixel viewport with `deviceScaleFactor: 4` is exactly
 * that geometry: the shell lays out in CSS pixels, so the extra device pixels change nothing about
 * the claim.
 *
 * Material that must survive the reflow: the shell must not gain a horizontal scrollbar, the three
 * pieces of chrome a user stays oriented by (toolbar, status bar, zoom cluster) must stay reachable,
 * the page canvas must still paint the whole document, and the A13 `sr-only` page text must still
 * carry the starter document's own words.
 *
 * The starter document is the fixture, exactly as in the 200% case: a US-Letter page titled
 * "Untitled" with two known body sentences, so the asserted text is a stable document fact rather
 * than something this spec typed.
 */

/**
 * Page count read at 100% zoom by the first test, compared against the reflowed run.
 *
 * The two tests cannot share a browser context (the second needs its own viewport), so the count is
 * the one value they hand over. Playwright runs one file's tests in order in one worker
 * (`fullyParallel: false`), and the 400% test fails loudly rather than silently skipping the
 * comparison if this is still `null`. This is the same handover the 200% spec uses.
 */
let pagesAtFullZoom: number | null = null;

/** The rendered page count, read off the DOM the way a user counts sheets in the page stack. */
async function renderedPageCount(page: Page): Promise<number> {
  return page.getByTestId("page").count();
}

/** The `N` in the status bar's "Page 1 / N". */
async function statusPageCount(page: Page): Promise<number> {
  const status = (await page.getByTestId("status-page").textContent())?.trim() ?? "";
  const match = /\/\s*(\d+)$/u.exec(status);
  expect(match, `the status bar should read "Page 1 / N", got "${status}"`).not.toBeNull();
  return Number(match?.[1] ?? NaN);
}

test.describe("at 100% zoom", () => {
  test("the page stack renders every page of the document", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openEditor(page);

    const count = await renderedPageCount(page);
    expect(await statusPageCount(page)).toBe(count);
    // A zero would mean the canvas never mounted and the 400% comparison below would be vacuous.
    expect(count).toBeGreaterThan(0);
    pagesAtFullZoom = count;

    expect(errors).toEqual([]);
  });
});

/**
 * 320x180 CSS px at `deviceScaleFactor: 4` — a 1280x720 window at 400% browser zoom.
 *
 * `test.use` is scoped to this block so the 100% test above keeps the suite's default window; the
 * geometry, not a CSS transform, is what the reflow claim is about.
 */
test.describe("at 400% browser zoom (320 CSS px reflow)", () => {
  test.use({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 4 });

  test("the shell reflows without horizontal scroll and stays operable", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openEditor(page);

    // WCAG 1.4.10: content must reflow into the 320px viewport without two-dimensional scrolling.
    // One pixel of tolerance absorbs sub-pixel rounding in the shell's borders — the same
    // tolerance, for the same reason, as the 200% case in `a11y-browser-zoom.spec.ts`; a real
    // overflow is tens of pixels wide.
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);

    // The three pieces of chrome a user needs to stay oriented: what the document is (toolbar),
    // where they are in it (status bar), and how close they are to the page (zoom cluster). Each
    // must be reachable — painted (visible) and scrollable-to within the viewport if the narrow
    // layout needs it — rather than clipped off the side by an overflow that cannot be scrolled.
    const toolbar = page.getByTestId("toolbar");
    await expect(toolbar).toBeVisible();
    await toolbar.scrollIntoViewIfNeeded();
    await expect(toolbar).toBeInViewport();

    const statusBar = page.getByTestId("status-bar");
    await expect(statusBar).toBeVisible();
    await statusBar.scrollIntoViewIfNeeded();
    await expect(statusBar).toBeInViewport();

    const zoomCluster = page.getByTestId("zoom-control");
    await expect(zoomCluster).toBeVisible();
    const zoomIn = page.getByTestId("zoom-in");
    await zoomIn.scrollIntoViewIfNeeded();
    await expect(zoomIn).toBeInViewport();

    // The zoom readout follows a real click, so the cluster is not merely painted. The readout is
    // the preset select itself (#465), so its selected option is the percentage.
    const level = page.getByTestId("zoom-select");
    const before = await level.inputValue();
    expect(before).toMatch(/^\d+$/u);
    await zoomIn.click();
    expect(await level.inputValue()).not.toBe(before);

    // The page canvas paints: visible, non-empty, and carrying the glyph runs of the document's
    // text rather than a white rectangle.
    const canvas = pageCanvas(page, 0);
    await expect(canvas).toBeVisible({ timeout: FONT_READY_CEILING_MS });
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.width ?? 0).toBeGreaterThan(0);
    expect(box?.height ?? 0).toBeGreaterThan(0);
    await expect(canvas.locator("text").first()).toBeVisible({ timeout: FONT_READY_CEILING_MS });

    // Reflow is a view, not a document edit: the page count the 100% run measured must survive it.
    expect(pagesAtFullZoom, "the 100% zoom test must record the page count first").not.toBeNull();
    const count = await renderedPageCount(page);
    expect(count).toBe(pagesAtFullZoom);
    expect(await statusPageCount(page)).toBe(count);

    // A13: the sr-only page text region still exists and still carries the starter document's own
    // words after the reflow, so the reading order a screen reader follows is not a casualty of the
    // narrow layout.
    const pageText = page.getByTestId("page-text").first();
    await expect(pageText).toBeAttached();
    await expect(pageText).toContainText("Start typing to make this page your own.");

    expect(errors).toEqual([]);
  });
});
