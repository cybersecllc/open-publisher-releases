import { expect, test } from "@playwright/test";

import {
  collectConsoleErrors,
  objectCount,
  openEditor,
  pageCanvas,
  panPasteboard,
} from "./editor-harness.js";

/**
 * Toolbar history controls (#196).
 *
 * The Insert menu already commits one undoable `CreateObject`; these tests drive the new clickable
 * Undo/Redo buttons, asserting the rendered object count — what the canvas actually paints — rather
 * than the store's history flags. Every point is page points at 100 % zoom.
 */

const PAGE_INSET_PX = 32;

test("drawing a shape, then Toolbar Undo removes it and Redo restores it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const board = await page.getByTestId("pasteboard").boundingBox();
  const canvas = await pageCanvas(page, 0).boundingBox();
  expect(board).not.toBeNull();
  expect(canvas).not.toBeNull();
  if (board === null || canvas === null) return;

  // Pan page 1's top-left to the pasteboard's inset so the drawn box is fully on screen.
  await panPasteboard(page, {
    x: board.x + PAGE_INSET_PX - canvas.x,
    y: board.y + PAGE_INSET_PX - canvas.y,
  });

  const before = await objectCount(page, 0);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-rect").click();
  await expect(page.getByTestId("pasteboard")).toHaveAttribute("data-draw-tool", "rect");

  const start = { x: board.x + PAGE_INSET_PX + 100, y: board.y + PAGE_INSET_PX + 100 };
  const end = { x: board.x + PAGE_INSET_PX + 300, y: board.y + PAGE_INSET_PX + 220 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();

  const drawn = before + 1;
  await expect.poll(async () => objectCount(page, 0)).toBe(drawn);

  const undoButton = page.getByTestId("toolbar-undo");
  const redoButton = page.getByTestId("toolbar-redo");
  await expect(undoButton).toBeEnabled();
  await expect(redoButton).toBeDisabled();

  await undoButton.click();
  await expect.poll(async () => objectCount(page, 0)).toBe(before);
  await expect(undoButton).toBeDisabled();
  await expect(redoButton).toBeEnabled();

  await redoButton.click();
  await expect.poll(async () => objectCount(page, 0)).toBe(drawn);
  await expect(undoButton).toBeEnabled();

  expect(errors).toEqual([]);
});

test("File → New blank document replaces the open document with an empty page", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  const starterCount = await objectCount(page, 0);
  expect(starterCount).toBeGreaterThan(0);

  await page.getByTestId("file-menu").click();
  await page.getByTestId("file-new").click();

  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect.poll(async () => objectCount(page, 0)).toBe(0);
  await expect(page.getByTestId("toolbar-undo")).toBeDisabled();

  expect(errors).toEqual([]);
});

test("the File menu labels its shortcuts for this platform", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("file-menu").click();

  // Chromium on the rig runs on Linux/Windows, where the platform chord is Ctrl, not Cmd.
  await expect(page.getByTestId("file-open")).toContainText("Ctrl+O");
  await expect(page.getByTestId("file-save")).toContainText("Ctrl+S");
  await expect(page.getByTestId("file-print")).toContainText("Ctrl+P");
});
