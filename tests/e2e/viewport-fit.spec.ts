import { expect, test, type Page } from "@playwright/test";

import { parseDocument, serializeOpub } from "../../packages/core/src/index.js";
import { openEditor, openViewMenu } from "./helpers";

/**
 * Viewport refit on document load and the X ruler origin on facing pages (issue #180).
 *
 * Two user-visible symptoms, both on spreads:
 *
 * - adopting a document left the previous view in place until "Fit page" was clicked, because the
 *   pasteboard's `ResizeObserver` does not fire when its size is unchanged — so opening a
 *   facing-pages `.opub` left page 1 half-clipped off the viewport;
 * - the X ruler measured from the document origin (page 1's top-left on a single-column layout),
 *   not the active page's edge, so on a spread its zero sat over empty pasteboard and a guide
 *   dragged out of it landed at the wrong X.
 *
 * Both assertions read only rendered geometry, exactly what the user sees.
 */

/** A three-page, facing-pages `.opub` built with the real core writer. */
function spreadOpub(): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_spread_180",
    title: "Facing spread",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: true,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [
      { id: "page_a", objects: [] },
      { id: "page_b", objects: [] },
      { id: "page_c", objects: [] },
    ],
    assets: {},
  });
  return Buffer.from(serializeOpub({ document, assets: {} }));
}

/** The page canvases' bounding boxes, in the order they are stacked. */
async function pageBoxes(page: Page) {
  return page
    .getByTestId("page")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
}

test("opening a facing-pages document fits page 1 inside the pasteboard", async ({ page }) => {
  await openEditor(page);
  // The starter document is single-column and already fitted; opening a spread must refit it.
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "false");

  await page.getByTestId("file-input").setInputFiles({
    name: "spread.opub",
    mimeType: "application/zip",
    buffer: spreadOpub(),
  });

  await expect(page.getByTestId("page")).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "true");

  const pasteboard = await page.getByTestId("pasteboard").boundingBox();
  expect(pasteboard).not.toBeNull();
  if (pasteboard === null) return;

  const [firstPage] = await pageBoxes(page);
  expect(firstPage).toBeDefined();
  if (firstPage === undefined) return;

  // Page 1 stands in the right-hand column at leftPt = 636 pt. After the refit it must sit wholly
  // inside the visible pasteboard, not hang off its left edge as it did before #180.
  expect(firstPage.x).toBeGreaterThanOrEqual(pasteboard.x - 1);
  expect(firstPage.y).toBeGreaterThanOrEqual(pasteboard.y - 1);
  expect(firstPage.x + firstPage.width).toBeLessThanOrEqual(pasteboard.x + pasteboard.width + 1);
  expect(firstPage.y + firstPage.height).toBeLessThanOrEqual(pasteboard.y + pasteboard.height + 1);
});

test("a guide dragged from the X ruler lands on page 1 of a spread", async ({ page }) => {
  await openEditor(page, "?pages=3");
  await openViewMenu(page);
  await page.getByTestId("toggle-spreads").click();
  await expect(page.getByTestId("page-stack")).toHaveAttribute("data-spreads", "true");
  // Fit page 1 so its whole width is visible on the pasteboard, then use the actual zoom.
  await page.getByTestId("zoom-fit-page").click();
  const zoom = Number(await page.getByTestId("ruler-x").getAttribute("data-zoom"));
  expect(zoom).toBeGreaterThan(0);

  const rulerBox = await page.getByTestId("ruler-x").boundingBox();
  const [firstPage] = await pageBoxes(page);
  expect(rulerBox).not.toBeNull();
  expect(firstPage).toBeDefined();
  if (rulerBox === null || firstPage === undefined) return;

  // Pointer one document inch into page 1, measured from the page's rendered left edge.
  const pointerX = firstPage.x + 72 * zoom;
  expect(pointerX).toBeGreaterThan(rulerBox.x);
  expect(pointerX).toBeLessThan(rulerBox.x + rulerBox.width);

  const guides = page.getByTestId("guide-line");
  const baseline = await guides.count();
  await page.mouse.move(pointerX, rulerBox.y + rulerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pointerX, rulerBox.y + rulerBox.height - 2, { steps: 4 });
  await page.mouse.up();

  await expect(guides).toHaveCount(baseline + 1);
  const dropped = guides.last();
  await expect(dropped).toHaveAttribute("data-guide-axis", "x");
  // Before #180 the origin omitted page 1's 636 pt left offset, so this drop clamped to the page
  // edge (612) instead of landing an inch in.
  expect(Number(await dropped.getAttribute("data-position"))).toBeCloseTo(72, 0);
});

/**
 * The top toolbar stays one row at the two laptop sizes the walkthrough used (#582).
 *
 * A control that wraps paints two lines of text inside one button, so every button in the bar must
 * be the same height as `Undo` — a two-word control that cannot wrap. The row itself must not
 * scroll horizontally either: `scrollWidth` past `clientWidth` is the "controls overflow at 1280px"
 * half of the report.
 *
 * Both measurements are proved in the same test: a probe button that is forced to wrap and a probe
 * spacer wider than the window are appended to the live toolbar, and the run asserts the reading
 * reports them before removing them. A layout check that has only ever been green over a toolbar
 * with slack in it proves nothing — the two controls are what make it discriminate.
 */
for (const [width, height] of [
  [1280, 800],
  [1440, 900],
] as const) {
  test(`the top toolbar is a single row at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openEditor(page);

    const toolbar = page.getByTestId("toolbar");
    await expect(toolbar).toBeVisible();

    const reading = await toolbar.evaluate((element) => {
      const reference = element.querySelector('[data-testid="toolbar-undo"]');
      const referenceHeight = reference?.getBoundingClientRect().height ?? 0;
      const tooTall = Array.from(element.querySelectorAll("button"))
        .map((button) => ({
          name: button.getAttribute("data-testid") ?? button.textContent ?? "?",
          height: button.getBoundingClientRect().height,
        }))
        .filter((button) => button.height > referenceHeight + 1)
        .map((button) => `${button.name} ${button.height}px > ${referenceHeight}px`);
      return {
        buttonCount: element.querySelectorAll("button").length,
        tooTall,
        overflowPx: element.scrollWidth - element.clientWidth,
      };
    });
    expect(reading.buttonCount).toBeGreaterThan(6);
    expect(reading.tooTall).toEqual([]);
    expect(reading.overflowPx).toBeLessThanOrEqual(1);

    // The same two measurements, over a toolbar that deliberately commits both faults.
    const probe = await toolbar.evaluate((element) => {
      const reference = element.querySelector('[data-testid="toolbar-undo"]');
      const referenceHeight = reference?.getBoundingClientRect().height ?? 0;
      const wrapping = document.createElement("button");
      wrapping.type = "button";
      wrapping.dataset.testid = "probe-wrapping-button";
      wrapping.textContent =
        "A label long enough that it cannot fit on one line of a narrow button";
      wrapping.style.width = "80px";
      // `whitespace-nowrap` on the real bar is exactly what prevents this; the probe overrides it so
      // the measurement is exercised against a control that wraps rather than asserted by eye.
      wrapping.style.whiteSpace = "normal";
      element.append(wrapping);
      // Squeeze the row instead of widening it: the spacers inside a flex row shrink, but the
      // buttons cannot (they carry whitespace-nowrap), so a 320px bar must report overflow.
      const originalWidth = element.style.width;
      element.style.width = "320px";
      const tooTall = Array.from(element.querySelectorAll("button"))
        .filter((button) => button.getBoundingClientRect().height > referenceHeight + 1)
        .map((button) => button.getAttribute("data-testid") ?? "?");
      const overflowPx = element.scrollWidth - element.clientWidth;
      wrapping.remove();
      element.style.width = originalWidth;
      return { tooTall, overflowPx };
    });
    expect(probe.tooTall).toContain("probe-wrapping-button");
    expect(probe.overflowPx).toBeGreaterThan(1);
  });
}
