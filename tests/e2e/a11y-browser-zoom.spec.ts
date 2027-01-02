import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, FONT_READY_CEILING_MS, openEditor, pageCanvas } from "./helpers";

/**
 * Browser zoom and the live accessibility tree (#40, WCAG 1.4.4 / A13), asserted in a real browser.
 *
 * the development repository's M6-GATE page row 9 and `docs/ACCESSIBILITY.md` §8 both recorded the same gap: no
 * browser-zoom run existed, so nothing showed that the shell survives a user resizing text to 200 %
 * or that the `sr-only` page text actually reaches a browser accessibility tree rather than just
 * the DOM. Two claims hold the editor up here:
 *
 * - **WCAG 1.4.4 (Resize text)**: at 200 % the page must not gain a horizontal scrollbar and its
 *   chrome must stay reachable. A 640x360 CSS-pixel viewport with `deviceScaleFactor: 2` is exactly
 *   what a 1280x720 window at 200 % browser zoom paints: the same CSS pixel geometry, twice the
 *   device pixels. Nothing else about the app changes, because the shell lays out in CSS pixels.
 * - **A13 in the accessibility tree**: `apps/web/src/a11y/pageText.ts` turns the painted
 *   `LayoutResult` back into words and `PageView` carries them in one `sr-only` region. A `sr-only`
 *   clip is still exposed to assistive tech, so the region's text is part of the tree — this spec
 *   asserts that, with the starter document's own words, instead of trusting the markup.
 *
 * The starter document is the fixture: `apps/web/src/state/starterDocument.ts` opens the editor on
 * a US-Letter page whose title frame reads "Untitled" and whose body frame carries two known
 * sentences, so the text asserted below is a stable document fact rather than something this spec
 * typed. A blank document would pass both tests vacuously.
 */

/**
 * Page count read at 100 % zoom by the first test, compared against the 200 % run.
 *
 * The two tests cannot share a browser context (the second needs its own viewport), so the count is
 * the one value they hand over. Playwright runs one file's tests in order in one worker
 * (`fullyParallel: false`), and the 200 % test fails loudly rather than silently skipping the
 * comparison if this is still `null`.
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
    // The starter document is one sheet; a zero would mean the canvas never mounted and the 200%
    // comparison below would be vacuous.
    expect(count).toBeGreaterThan(0);
    pagesAtFullZoom = count;

    expect(errors).toEqual([]);
  });
});

/**
 * 640x360 CSS px at `deviceScaleFactor: 2` — a 1280x720 window at 200% browser zoom.
 *
 * `test.use` is scoped to this block so the 100% test above keeps the suite's default window; the
 * geometry, not a CSS transform, is what the browser-zoom claim is about.
 */
test.describe("at 200% browser zoom", () => {
  test.use({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 2 });

  test("the shell reflows without horizontal scroll and stays operable", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openEditor(page);

    // WCAG 1.4.4: the page must not require horizontal scrolling at 200%. One pixel of tolerance
    // absorbs sub-pixel rounding in the shell's borders; a real overflow is tens of pixels wide.
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);

    // The three pieces of chrome a user needs to stay oriented: what the document is (toolbar),
    // where they are in it (status bar), and how close they are to the page (zoom cluster).
    await expect(page.getByTestId("toolbar")).toBeVisible();
    await expect(page.getByTestId("status-bar")).toBeVisible();
    const zoomCluster = page.getByTestId("zoom-control");
    await expect(zoomCluster).toBeVisible();
    // Clipped chrome is not operable chrome: the cluster has to sit inside the window, not just
    // exist in the DOM.
    await expect(zoomCluster).toBeInViewport();

    // The zoom readout follows a real click, so the cluster is not merely painted. The readout
    // is the preset select itself (#465), so its selected option is the percentage.
    const level = page.getByTestId("zoom-select");
    const before = await level.inputValue();
    expect(before).toMatch(/^\d+$/u);
    await page.getByTestId("zoom-in").click();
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

    // Zoom is a view, not a document edit: the page count the 100% run measured must survive it.
    expect(pagesAtFullZoom, "the 100% zoom test must record the page count first").not.toBeNull();
    const count = await renderedPageCount(page);
    expect(count).toBe(pagesAtFullZoom);
    expect(await statusPageCount(page)).toBe(count);

    expect(errors).toEqual([]);
  });
});

test.describe("the sr-only page text in the accessibility tree", () => {
  test("the document's words are exposed with its real text", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openEditor(page);

    // A13: the region is the page pane's accessible description, so its words announce with the
    // page even though nothing paints them.
    const pageRegion = page.getByRole("listbox", { name: "Page canvas" });
    const pageText = page.getByTestId("page-text").first();
    await expect(pageText).toBeAttached();
    await expect(pageText).toContainText("Start typing to make this page your own.");

    // The region's paragraphs are real text nodes in the live accessibility tree, in reading order:
    // the title frame, then the two body paragraphs. A snapshot is generated by Chromium's own
    // accessibility tree, so this fails if the region is `aria-hidden`, `display:none`, or empty.
    await expect(pageText).toMatchAriaSnapshot(`
      - paragraph: Untitled
      - paragraph: Start typing to make this page your own. Everything you add stays on your machine.
      - paragraph: Add text, images and shapes from the toolbar, arrange them on the page, then save your work as a .opub file.
    `);

    // And the pane's accessible description carries the same words: the tree's own path from the
    // canvas to the text, not a second reading of the DOM.
    await expect(pageRegion).toHaveAccessibleDescription(
      /Start typing to make this page your own\./u,
    );

    expect(errors).toEqual([]);
  });
});
