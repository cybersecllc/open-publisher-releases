import { expect, test, type Page } from "@playwright/test";

import { openEditor, selectObject } from "./editor-harness";

/**
 * Quick-format bar at laptop size (issue #608).
 *
 * The bar is a single 36 px strip under the toolbar. At a 1366 x 768 window the text controls used
 * to run past its right edge and `overflow-x-auto` clipped them: Right, Justify and both list
 * toggles were outside the strip with no affordance saying they were there. These tests measure the
 * real geometry — the strip's `clientWidth` against its `scrollWidth`, and every control's client
 * rect against the strip's — instead of trusting the CSS, then prove the extras are reachable
 * through the `More` toggle and still do what they did.
 */

/** The extras the strip hands to the `More` panel below {@link 1500} px of window width. */
const EXTRAS = [
  "quick-format-tracking",
  "quick-format-case",
  "quick-format-line-height",
  "quick-format-space-before",
  "quick-format-space-after",
  "quick-format-first-line-indent",
] as const;

/** The controls the strip must never clip: the four alignments and both list toggles (#608). */
const ALIGN_AND_LIST = [
  "quick-format-align-left",
  "quick-format-align-center",
  "quick-format-align-right",
  "quick-format-align-justify",
  "quick-format-list-bullet",
  "quick-format-list-numbered",
] as const;

interface Measurement {
  readonly bar: { left: number; right: number; clientWidth: number; scrollWidth: number };
  readonly clipped: readonly string[];
}

/** Measures the strip and every control it currently renders. */
async function measureBar(page: Page): Promise<Measurement> {
  return page.evaluate(() => {
    const bar = document.querySelector('[data-testid="quick-format-bar"]');
    if (bar === null) throw new Error("quick-format-bar is not mounted");
    const barRect = bar.getBoundingClientRect();
    const nodes = Array.from(
      bar.querySelectorAll<HTMLElement>("button, input, select, [role='group']"),
    ).filter((node) => node.getClientRects().length > 0);
    return {
      bar: {
        left: barRect.left,
        right: barRect.right,
        clientWidth: bar.clientWidth,
        scrollWidth: bar.scrollWidth,
      },
      clipped: nodes
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left < barRect.left - 0.5 || rect.right > barRect.right + 0.5;
        })
        .map((node) => node.dataset.testid ?? node.getAttribute("aria-label") ?? node.tagName),
    };
  });
}

/**
 * Asserts the strip holds its contents: no horizontal overflow, nothing painted past either edge,
 * and every alignment and list control fully inside it.
 */
async function expectStripFits(page: Page): Promise<Measurement> {
  const measured = await measureBar(page);
  console.log(`quick-format bar: ${JSON.stringify(measured)}`);

  expect(measured.bar.scrollWidth).toBeLessThanOrEqual(measured.bar.clientWidth + 1);
  expect(measured.clipped).toEqual([]);

  for (const testId of ALIGN_AND_LIST) {
    const control = page.getByTestId(testId);
    await expect(control, testId).toBeVisible();
    const box = await control.boundingBox();
    expect(box, `${testId} should have a box`).not.toBeNull();
    expect(box!.x, `${testId} left edge`).toBeGreaterThanOrEqual(measured.bar.left);
    expect(box!.x + box!.width, `${testId} right edge`).toBeLessThanOrEqual(measured.bar.right);
  }
  return measured;
}

test.describe("quick-format bar at 1366 x 768", () => {
  test.use({ viewport: { width: 1366, height: 768 } });

  test("fits its text controls and keeps alignment and lists inside the strip", async ({
    page,
  }) => {
    await openEditor(page);
    await selectObject(page, "body-frame");
    await expect(page.getByTestId("quick-format-align")).toBeVisible();

    await expectStripFits(page);

    // The extras are not merely clipped off-screen: they are out of the row and behind the
    // affordance, which says so through `aria-expanded`.
    const more = page.getByTestId("quick-format-more");
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    for (const testId of EXTRAS) await expect(page.getByTestId(testId)).toHaveCount(0);
  });

  test("the More toggle reveals every extra and leaves their behaviour untouched", async ({
    page,
  }) => {
    await openEditor(page);
    await selectObject(page, "body-frame");

    const more = page.getByTestId("quick-format-more");
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");

    const panel = page.getByTestId("quick-format-more-panel");
    await expect(panel).toBeVisible();
    for (const testId of EXTRAS) await expect(page.getByTestId(testId), testId).toBeVisible();

    // The panel is a real affordance, so its controls keep working: one press on Justify paints the
    // pressed state the Inspector's own alignment buttons report.
    await page.getByTestId("quick-format-line-height").fill("1.6");
    await page.getByTestId("quick-format-align-justify").click();
    await expect(page.getByTestId("quick-format-align-justify")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("quick-format-align-left")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await page.getByTestId("quick-format-list-bullet").click();
    await expect(page.getByTestId("quick-format-list-bullet")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // A second press closes it, like the bar's other transient chrome.
    await more.click();
    await expect(panel).toHaveCount(0);
    await expect(more).toHaveAttribute("aria-expanded", "false");
  });
});

test.describe("quick-format bar below 1366 px", () => {
  test("a 1024 px window still shows alignment and lists inside the strip", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await openEditor(page);
    await selectObject(page, "body-frame");
    await expect(page.getByTestId("quick-format-align")).toBeVisible();

    await expectStripFits(page);
    await expect(page.getByTestId("quick-format-more")).toBeVisible();
  });
});

test.describe("quick-format bar on a wide window", () => {
  test("at 1500 px every control is inline and no affordance is needed", async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await openEditor(page);
    await selectObject(page, "body-frame");
    await expect(page.getByTestId("quick-format-align")).toBeVisible();

    await expectStripFits(page);
    await expect(page.getByTestId("quick-format-more")).toHaveCount(0);
    for (const testId of EXTRAS) await expect(page.getByTestId(testId), testId).toBeVisible();
  });
});
