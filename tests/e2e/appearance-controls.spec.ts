import { expect, test, type Page } from "@playwright/test";

import {
  collectConsoleErrors,
  openEditor,
  pageCanvas,
  panPasteboard,
  undo,
} from "./editor-harness.js";

/**
 * Inspector appearance controls (#187): fill, stroke, stroke width, opacity and corner radius.
 *
 * One rectangle is drawn on page 1, then each control is exercised through the Inspector and read
 * back off the SVG element the canvas actually paints — never off the store. After every change a
 * single Ctrl+Z must restore the previous attribute exactly, which is what "one command per change,
 * one undo step" means to a user.
 *
 * Points are page points at 100 % zoom (1 pt = 1 CSS px); the page is panned so its top-left corner
 * sits 32 px inside the pasteboard, the same setup `draw-mode.spec.ts` uses.
 */

const PAGE_INSET_PX = 32;

/** Sets a range input's value the way React's `onChange` hears it (native setter + input event). */
async function setRange(page: Page, testId: string, value: number): Promise<void> {
  await page.getByTestId(testId).evaluate((element, next) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, String(next));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

/** Draws a 200 × 120 pt rectangle at (100, 100) and returns the painted `<rect>` for it. */
async function drawRectangle(page: Page) {
  await page.getByTestId("zoom-100").click();

  const board = await page.getByTestId("pasteboard").boundingBox();
  const canvas = await pageCanvas(page, 0).boundingBox();
  expect(board).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (board === null || canvas === null) throw new Error("canvas has no bounding box");

  // Pan page 1's top-left to the pasteboard's inset so the drawn points are visible.
  await panPasteboard(page, {
    x: board.x + PAGE_INSET_PX - canvas.x,
    y: board.y + PAGE_INSET_PX - canvas.y,
  });

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-rect").click();
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "rect");

  await page.mouse.move(board.x + PAGE_INSET_PX + 100, board.y + PAGE_INSET_PX + 100);
  await page.mouse.down();
  await page.mouse.move(board.x + PAGE_INSET_PX + 300, board.y + PAGE_INSET_PX + 220, {
    steps: 8,
  });
  await page.mouse.up();

  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(objectId).not.toBeNull();
  const rect = pageCanvas(page, 0).locator(`rect[data-object-id="${objectId}"]`).first();
  await expect(rect).toBeVisible();
  return rect;
}

test("fill, stroke, opacity and corner radius each edit in one undo step", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const rect = await drawRectangle(page);

  // The control set for a rect: fill, stroke (colour / width / dash), opacity, corner radius.
  await expect(page.getByTestId("inspector-appearance")).toBeVisible();
  await expect(page.getByTestId("stroke-colour")).toBeVisible();
  await expect(page.getByTestId("stroke-width")).toBeVisible();
  await expect(page.getByTestId("stroke-dash")).toBeVisible();
  await expect(page.getByTestId("object-opacity")).toBeVisible();
  await expect(page.getByTestId("corner-radius")).toBeVisible();

  // A fresh rectangle has no stroke at all: the painter writes `stroke="none"`.
  await expect(rect).toHaveAttribute("stroke", "none");
  expect(await rect.getAttribute("stroke-width")).toBeNull();

  // --- Stroke colour: one command, and it brings the 1 pt default width with it. ---
  await page.getByTestId("stroke-colour").fill("#ff0000");
  await page.getByTestId("stroke-colour").blur();
  await expect(rect).toHaveAttribute("stroke", "#ff0000");
  await expect(rect).toHaveAttribute("stroke-width", "1");

  // --- Stroke width: one more command; a single undo restores exactly 1 pt. ---
  await page.getByTestId("stroke-width").fill("4");
  await page.getByTestId("stroke-width").blur();
  await expect(rect).toHaveAttribute("stroke-width", "4");
  await undo(page);
  await expect(rect).toHaveAttribute("stroke-width", "1");
  await undo(page);
  await expect(rect).toHaveAttribute("stroke", "none");
  expect(await rect.getAttribute("stroke-width")).toBeNull();

  // --- Fill colour: undo puts back the exact previous fill. ---
  const fillBefore = await rect.getAttribute("fill");
  await page.getByTestId("fill-solid-trigger").click();
  await page.getByTestId("fill-solid-hex").fill("#00aa00");
  await page.getByTestId("fill-solid-hex").press("Enter");
  await page.keyboard.press("Escape");
  await expect(rect).toHaveAttribute("fill", "#00aa00");
  await undo(page);
  await expect(rect).toHaveAttribute("fill", fillBefore ?? "");

  // --- None: the popover's None toggle is the same edit as the Mode select's None — fillColor
  // null, the Mode becomes "none" (so the solid picker is gone) and undo restores both. ---
  await page.getByTestId("fill-solid-trigger").click();
  await page.getByTestId("fill-solid-none").click();
  await expect(rect).toHaveAttribute("fill", "none");
  await expect(page.getByTestId("fill-mode")).toHaveValue("none");
  await expect(page.getByTestId("fill-solid-trigger")).toHaveCount(0);
  await undo(page);
  await expect(rect).toHaveAttribute("fill", fillBefore ?? "");
  await expect(page.getByTestId("fill-mode")).toHaveValue("solid");

  // --- Opacity: the painter folds it into fill-opacity. ---
  await setRange(page, "object-opacity", 40);
  await page.getByTestId("object-opacity").blur();
  await expect(page.getByTestId("object-opacity-value")).toHaveText("40%");
  expect(Number(await rect.getAttribute("fill-opacity"))).toBeCloseTo(0.4, 3);
  await undo(page);
  await expect(page.getByTestId("object-opacity-value")).toHaveText("100%");
  expect(Number(await rect.getAttribute("fill-opacity"))).toBeCloseTo(1, 3);

  // --- Corner radius: the rect's rx/ry. ---
  await page.getByTestId("corner-radius").fill("8");
  await page.getByTestId("corner-radius").blur();
  await expect(rect).toHaveAttribute("rx", "8");
  await expect(rect).toHaveAttribute("ry", "8");
  await undo(page);
  await expect(rect).toHaveAttribute("rx", "0");

  // --- Stroke dash: a shape-only control, painted as stroke-dasharray. ---
  await page.getByTestId("stroke-colour").fill("#ff0000");
  await page.getByTestId("stroke-colour").blur();
  await page.getByTestId("stroke-dash").selectOption("dashed");
  await page.getByTestId("stroke-dash").blur();
  await expect(rect).toHaveAttribute("stroke-dasharray", "4 2");
  await undo(page);
  expect(await rect.getAttribute("stroke-dasharray")).toBeNull();

  expect(errors).toEqual([]);
});
