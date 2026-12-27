import { expect, test } from "@playwright/test";

import {
  FONT_READY_CEILING_MS,
  collectConsoleErrors,
  openEditor,
  openStudioTab,
  openViewMenu,
} from "./helpers";
import { STARTER_RULE, layerRow } from "./editor-harness.js";

/**
 * Editor shell (issue #23): the frame, the rulers, and the pasteboard transform.
 *
 * These assert what a user can see — the shell exists, 400% keeps the page under the same centre,
 * and a ruler tick really is 72 px per inch at 100% — plus the invariant that keeps a long document
 * smooth: panning moves a transform and never re-lays out the page stack.
 */

const POINTS_PER_INCH = 72;
const POINTS_PER_MM = 72 / 25.4;

test("editor shell renders with toolbar, rail, rulers and inspector", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Readiness (fonts + first painted canvas) is the shared helper's job; the shell around it is
  // then asserted at the default timeout.
  await openEditor(page);

  await expect(page.getByTestId("toolbar")).toBeVisible();
  await expect(page.getByTestId("pages-rail")).toBeVisible();
  await expect(page.getByTestId("inspector")).toBeVisible();
  await expect(page.getByTestId("zoom-control")).toBeVisible();
  await expect(page.getByTestId("ruler-x")).toBeVisible();
  await expect(page.getByTestId("ruler-y")).toBeVisible();

  // The shell opens a real US-Letter document from @opub/core.
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 1");
  await expect(page.getByTestId("inspector-page-size")).toHaveText("8.50 × 11.00 in");

  expect(errors).toEqual([]);
});

test("skip link is the first tab stop, shows the authored focus ring, and focuses the page area", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // One Tab from the untouched page must land on the skip link — nothing may precede it.
  await page.keyboard.press("Tab");
  const skip = page.getByTestId("skip-link");
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();

  // The ring is authored, not the UA default: 2px solid at a 2px offset (#40, A4), in the theme's
  // focus token. The colour is read from that token inside the page rather than pinned to one
  // theme's hex — #586 made Light the default and gave it a darker ring for contrast, so a literal
  // here would describe the theme that is no longer the default.
  const styles = await skip.evaluate((element) => {
    const computed = getComputedStyle(element);
    const tokenProbe = document.createElement("span");
    tokenProbe.style.color = "var(--opub-focus-ring)";
    element.parentElement?.appendChild(tokenProbe);
    const tokenColour = getComputedStyle(tokenProbe).color;
    tokenProbe.remove();
    return {
      width: computed.outlineWidth,
      style: computed.outlineStyle,
      colour: computed.outlineColor,
      offset: computed.outlineOffset,
      tokenColour,
    };
  });
  expect(styles).toMatchObject({ width: "2px", style: "solid", offset: "2px" });
  // A token that resolves to nothing would leave `outline-color` at the UA's own value.
  expect(styles.tokenColour).toBe("rgb(67, 56, 202)");
  expect(styles.colour).toBe(styles.tokenColour);

  // Activating it moves focus to the main region, which is programmatically focusable.
  await page.keyboard.press("Enter");
  await expect(page.locator("#opub-main")).toBeFocused();

  expect(errors).toEqual([]);
});

test("the status bar's font state is a live status region, not a silent readout", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  // Readiness settles inside openEditor: the region is audited after the text it announces changed.
  await openEditor(page);

  const region = page.getByTestId("font-status");
  await expect(region).toHaveRole("status");
  await expect(region).toContainText("Fonts ready");

  // The measurement dump next to it is data, not an announcement, and must stay outside the region.
  await expect(page.getByTestId("font-probe")).not.toHaveRole("status");

  expect(errors).toEqual([]);
});

test("zooming to 400% keeps the page centred", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await page.getByTestId("zoom-select").selectOption("400");
  // The select *is* the readout since #465: its selected option is the current percentage.
  expect(await page.getByTestId("zoom-select").inputValue()).toBe("400");

  const pageBox = await page.getByTestId("page").first().boundingBox();
  const boardBox = await page.getByTestId("pasteboard").boundingBox();
  expect(pageBox).not.toBeNull();
  expect(boardBox).not.toBeNull();

  const pageCentre = {
    x: (pageBox?.x ?? 0) + (pageBox?.width ?? 0) / 2,
    y: (pageBox?.y ?? 0) + (pageBox?.height ?? 0) / 2,
  };
  const boardCentre = {
    x: (boardBox?.x ?? 0) + (boardBox?.width ?? 0) / 2,
    y: (boardBox?.y ?? 0) + (boardBox?.height ?? 0) / 2,
  };

  expect(Math.abs(pageCentre.x - boardCentre.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(pageCentre.y - boardCentre.y)).toBeLessThanOrEqual(2);

  expect(errors).toEqual([]);
});

test("ruler ticks follow the display unit and the point scale at 100%", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await page.getByTestId("zoom-100").click();
  expect(await page.getByTestId("zoom-select").inputValue()).toBe("100");

  const rulerX = page.getByTestId("ruler-x");
  await expect(rulerX).toHaveAttribute("data-unit", "in");
  await expect(rulerX).toHaveAttribute("data-zoom", "1");

  const tick = (value: number) =>
    page.locator(`[data-testid="ruler-tick-x"][data-value="${value}"]`);

  await expect(tick(0)).toHaveCount(1);
  await expect(tick(1)).toHaveCount(1);
  await expect(tick(2)).toHaveCount(1);
  await expect(page.locator('[data-testid="ruler-label-x"][data-value="1"]')).toHaveText("1");

  const box0 = await tick(0).boundingBox();
  const box1 = await tick(1).boundingBox();
  const box2 = await tick(2).boundingBox();
  expect(box0 && box1 && box2).toBeTruthy();

  // One inch of ruler really is 72 css px at 100%.
  expect(Math.abs((box1?.x ?? 0) - (box0?.x ?? 0) - POINTS_PER_INCH)).toBeLessThanOrEqual(1);
  expect(Math.abs((box2?.x ?? 0) - (box1?.x ?? 0) - POINTS_PER_INCH)).toBeLessThanOrEqual(1);

  // Same page, millimetre rulers: labels every 20 mm, spaced 20 × 72 / 25.4 px apart.
  // The Units selector lives in the View popover (#582), so open it first.
  await openViewMenu(page);
  await page.getByTestId("unit-select").selectOption("mm");
  await expect(rulerX).toHaveAttribute("data-unit", "mm");
  await expect(page.getByTestId("inspector")).toHaveAttribute("data-unit", "mm");

  const mmTick = (value: number) =>
    page.locator(`[data-testid="ruler-tick-x"][data-value="${value}"]`);
  await expect(page.locator('[data-testid="ruler-label-x"][data-value="20"]')).toHaveCount(1);

  const mm0 = await mmTick(0).boundingBox();
  const mm20 = await mmTick(20).boundingBox();
  const mm40 = await mmTick(40).boundingBox();
  expect(mm0 && mm20 && mm40).toBeTruthy();

  expect(Math.abs((mm20?.x ?? 0) - (mm0?.x ?? 0) - 20 * POINTS_PER_MM)).toBeLessThanOrEqual(1);
  expect(Math.abs((mm40?.x ?? 0) - (mm20?.x ?? 0) - 20 * POINTS_PER_MM)).toBeLessThanOrEqual(1);

  // The inspector reports the same page in the new unit.
  await expect(page.getByTestId("inspector-page-size")).toHaveText("215.90 × 279.40 mm");

  expect(errors).toEqual([]);
});

test("a 16-page document pans by transform without re-laying out", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page, "?pages=16");

  await expect(page.getByTestId("page")).toHaveCount(16);
  await expect(page.getByTestId("pages-rail").locator('[data-testid="page-thumb"]')).toHaveCount(
    16,
  );

  // Every page only becomes a laid-out canvas once the bundled fonts (and therefore layout) are
  // ready. Wait for that paint to settle first, so the mutation count below measures panning and not
  // the shell swapping its empty page for the renderer. Font readiness is already gated by
  // openEditor; this is the per-page count that follows it.
  await expect(page.getByTestId("page-canvas")).toHaveCount(16, {
    timeout: FONT_READY_CEILING_MS,
  });

  const stack = page.getByTestId("page-stack");
  const before = await stack.evaluate((element) => (element as HTMLElement).style.transform);

  // Count DOM structural mutations inside the page stack while the user drags the canvas.
  await stack.evaluate((element) => {
    const target = window as unknown as { __stackMutations: number };
    target.__stackMutations = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "childList") target.__stackMutations += 1;
      }
    });
    observer.observe(element, { childList: true, subtree: true });
  });

  // #25 decision: a left-drag on empty page space draws a marquee and never pans; only the
  // middle button moves the pasteboard. Both gestures start at the same point — page 1's
  // bottom-left margin, clear of every object — so the transform shows which one moved the view.
  const pageBox = await page.getByTestId("page").first().boundingBox();
  expect(pageBox).not.toBeNull();
  const startX = (pageBox?.x ?? 0) + 10;
  const startY = (pageBox?.y ?? 0) + (pageBox?.height ?? 0) - 10;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 24, startY - 24, { steps: 6 });
  await expect(page.getByTestId("marquee")).toBeVisible();
  const afterLeftDrag = await stack.evaluate((element) => (element as HTMLElement).style.transform);
  await page.mouse.up();
  await expect(page.getByTestId("marquee")).toBeHidden();
  expect(afterLeftDrag).toBe(before);

  // Pan is the middle-button drag (#25 gave left-drag on empty page space to marquee-select).
  await page.mouse.move(startX, startY);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(startX + 40, startY + 60, { steps: 6 });
  await page.mouse.move(startX + 90, startY + 120, { steps: 6 });
  await page.mouse.up({ button: "middle" });

  const after = await stack.evaluate((element) => (element as HTMLElement).style.transform);
  expect(after).not.toBe(before);
  expect(after).toContain("translate");

  const mutations = await stack.evaluate(
    () => (window as unknown as { __stackMutations: number }).__stackMutations,
  );
  expect(typeof mutations).toBe("number");
  expect(mutations).toBe(0);

  expect(errors).toEqual([]);
});

test("layer controls carry their object's state as a name and a pressed value", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // Layers is its own rail destination now (#269); the list only mounts when that tab is open.
  await openStudioTab(page, "layers");

  // The list is a named set, so its controls do not announce into an unlabelled group (A6).
  await expect(page.getByTestId("layers-list")).toHaveAccessibleName("Layers");

  const row = layerRow(page, STARTER_RULE);
  await expect(row).toHaveAttribute("data-visible", "true");
  await expect(row).toHaveAttribute("data-locked", "false");
  await expect(row).toHaveAttribute("data-selected", "false");

  // Selection membership is the pressed state of the row's select button (A6).
  const select = row.getByTestId("layer-select");
  await expect(select).toHaveAttribute("aria-pressed", "false");
  await select.click();
  await expect(row).toHaveAttribute("data-selected", "true");
  await expect(select).toHaveAttribute("aria-pressed", "true");

  // The toggles are found by the state word a screen reader hears, not by an action label (A7).
  const visibility = page.getByRole("button", { name: `${STARTER_RULE}: visible` });
  await expect(visibility).toHaveAttribute("aria-pressed", "true");
  await visibility.click();
  await expect(row).toHaveAttribute("data-visible", "false");
  await expect(row.getByTestId("layer-visibility")).toHaveAccessibleName(`${STARTER_RULE}: hidden`);
  await expect(row.getByTestId("layer-visibility")).toHaveAttribute("aria-pressed", "false");

  const lock = page.getByRole("button", { name: `${STARTER_RULE}: unlocked` });
  await expect(lock).toHaveAttribute("aria-pressed", "false");
  await lock.click();
  await expect(row).toHaveAttribute("data-locked", "true");
  await expect(row.getByTestId("layer-lock")).toHaveAccessibleName(`${STARTER_RULE}: locked`);
  await expect(row.getByTestId("layer-lock")).toHaveAttribute("aria-pressed", "true");

  expect(errors).toEqual([]);
});
