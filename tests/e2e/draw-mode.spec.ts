import { expect, test } from "@playwright/test";

import {
  collectConsoleErrors,
  layerRow,
  objectCount,
  openEditor,
  openStudioTab,
  pageCanvas,
  panPasteboard,
  selectionBox,
  undo,
} from "./editor-harness.js";

/**
 * Click-and-drag draw mode (issue #259).
 *
 * The insert tools used to drop a fixed-size object in the page centre. Arm Rectangle, drag a box
 * on Page 1, and the resulting object must match the drag exactly — read back through the
 * selection frame, which draws the committed document geometry, never the store. Escape must
 * leave the document untouched.
 *
 * Points are page points at 100 % zoom (1 pt = 1 CSS px). The page is panned so its top-left
 * corner sits 32 px inside the pasteboard, putting (100, 100) → (300, 220) fully on screen.
 */

const PAGE_INSET_PX = 32;

test("a rectangle drawn on the page matches the dragged bounds", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const board = await page.getByTestId("pasteboard").boundingBox();
  const canvas = await pageCanvas(page, 0).boundingBox();
  expect(board).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (board === null || canvas === null) return;

  // Pan page 1's top-left to the pasteboard's inset so the drawn points are visible.
  await panPasteboard(page, {
    x: board.x + PAGE_INSET_PX - canvas.x,
    y: board.y + PAGE_INSET_PX - canvas.y,
  });

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-rect").click();
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "rect");
  await expect(page.getByTestId("draw-mode")).toContainText("Rectangle");

  const start = { x: board.x + PAGE_INSET_PX + 100, y: board.y + PAGE_INSET_PX + 100 };
  const end = { x: board.x + PAGE_INSET_PX + 300, y: board.y + PAGE_INSET_PX + 220 };

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });

  // The live ghost box carries the same page points the pointer has dragged over.
  const ghost = page.getByTestId("draw-ghost");
  await expect(ghost).toBeVisible();
  await expect(ghost).toHaveAttribute("data-x", "100");
  await expect(ghost).toHaveAttribute("data-y", "100");
  await expect(ghost).toHaveAttribute("data-width", "200");
  await expect(ghost).toHaveAttribute("data-height", "120");

  await page.mouse.up();

  const drawn = await selectionBox(page);
  expect(drawn.x).toBeCloseTo(100, 1);
  expect(drawn.y).toBeCloseTo(100, 1);
  expect(drawn.width).toBeCloseTo(200, 1);
  expect(drawn.height).toBeCloseTo(120, 1);

  // Completing one draw returns to Select mode, and the whole gesture is one undo step.
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "select");
  await expect(page.getByTestId("draw-ghost")).toBeHidden();
  await expect(page.getByTestId("draw-mode")).toBeHidden();

  const afterDraw = await objectCount(page, 0);
  await undo(page);
  await expect.poll(async () => objectCount(page, 0)).toBe(afterDraw - 1);

  expect(errors).toEqual([]);
});

test("Escape cancels draw mode without creating an object", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const before = await objectCount(page, 0);
  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-ellipse").click();
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "ellipse");

  await page.keyboard.press("Escape");

  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "select");
  await expect(page.getByTestId("draw-mode")).toBeHidden();
  await expect.poll(async () => objectCount(page, 0)).toBe(before);

  expect(errors).toEqual([]);
});

test("a text frame drawn on the page matches the dragged bounds and is one undo step", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const board = await page.getByTestId("pasteboard").boundingBox();
  const canvas = await pageCanvas(page, 0).boundingBox();
  expect(board).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (board === null || canvas === null) return;

  await panPasteboard(page, {
    x: board.x + PAGE_INSET_PX - canvas.x,
    y: board.y + PAGE_INSET_PX - canvas.y,
  });

  const before = await objectCount(page, 0);
  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-text").click();
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "text");
  await expect(page.getByTestId("draw-mode")).toContainText("Text frame");

  const start = { x: board.x + PAGE_INSET_PX + 120, y: board.y + PAGE_INSET_PX + 140 };
  const end = { x: board.x + PAGE_INSET_PX + 380, y: board.y + PAGE_INSET_PX + 320 };

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await expect(page.getByTestId("draw-ghost")).toHaveAttribute("data-width", "260");
  await expect(page.getByTestId("draw-ghost")).toHaveAttribute("data-height", "180");
  await page.mouse.up();

  // The rendered object is the dragged box, and it is a text frame (the Layers row's type).
  await expect.poll(async () => objectCount(page, 0)).toBe(before + 1);
  const drawn = await selectionBox(page);
  expect(drawn.x).toBeCloseTo(120, 1);
  expect(drawn.y).toBeCloseTo(140, 1);
  expect(drawn.width).toBeCloseTo(260, 1);
  expect(drawn.height).toBeCloseTo(180, 1);

  const id = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(id).not.toBeNull();
  if (id !== null) {
    // The Layers list only mounts when its rail destination is open (#269), so switch to it before
    // asking for the row; the row's type is what proves the drawn object is a text frame.
    await openStudioTab(page, "layers");
    await expect(layerRow(page, id)).toHaveAttribute("data-object-type", "text");
  }

  // One draw per armed tool, and one undo is the whole gesture.
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "select");
  await undo(page);
  await expect.poll(async () => objectCount(page, 0)).toBe(before);

  expect(errors).toEqual([]);
});
