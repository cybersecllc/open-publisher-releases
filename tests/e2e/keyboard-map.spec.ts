import { expect, test, type Page } from "@playwright/test";

import {
  STARTER_RULE,
  collectConsoleErrors,
  objectCount,
  objectFrame,
  openEditor,
  redo,
  selectObject,
  selectionBox,
  selectionBoxAttrs,
  shiftClickObject,
  undo,
} from "./editor-harness.js";

/**
 * Documented keyboard map (`docs/SHORTCUTS.md`, issue #30 / gate #33).
 *
 * One assertion per implemented keyboard binding: history aliases, nudge steps, Delete/Backspace,
 * duplicate, Escape, save/open, export-dialog Escape, and the wheel zoom/pan gestures. Pointer
 * gestures already covered elsewhere (marquee in `editor-shell`, guides in `pages`, snapping in
 * `smart-guides`, export in `export`) are not duplicated here.
 *
 * The rows the document marks **not implemented** (`Space`+drag, right-click) are deliberately not
 * exercised: this file does not invent behaviour the app lacks. `Mod+A` and the zoom chords
 * (`Mod+=`/`Mod++`, `Mod+-`, `Mod+0`) are implemented (#470) and are covered at the handler level
 * by `tests/unit/editing-select-all.test.ts` and `tests/unit/editing-view-zoom.test.ts`, not here.
 */

async function wheel(
  page: Page,
  init: { deltaX?: number; deltaY?: number; ctrlKey?: boolean },
): Promise<void> {
  const board = page.getByTestId("pasteboard");
  const box = await board.boundingBox();
  if (box === null) throw new Error("pasteboard has no bounding box");
  const at = {
    ...init,
    clientX: Math.round(box.x + box.width / 2),
    clientY: Math.round(box.y + box.height / 2),
  };
  await board.evaluate((element, options) => {
    element.dispatchEvent(new WheelEvent("wheel", { ...options, bubbles: true, cancelable: true }));
  }, at);
}

test("arrow keys nudge 1 pt and Shift+Arrow 10 pt, with both redo aliases", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const before = await selectionBoxAttrs(page);
  const x0 = Number(before.x);

  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0 + 1, 3);
  await undo(page);
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0, 3);

  // Ctrl+Shift+Z re-applies the 1 pt nudge.
  await redo(page);
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0 + 1, 3);
  await undo(page);

  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0 + 10, 3);
  await undo(page);
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0, 3);

  // Ctrl+Y is the second documented redo alias.
  await page.keyboard.press("Control+y");
  await expect.poll(async () => (await selectionBox(page)).x).toBeCloseTo(x0 + 10, 3);

  expect(errors).toEqual([]);
});

test("duplicate offsets a copy; Delete and Backspace both delete it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const original = await selectionBox(page);
  const before = await objectCount(page);

  await page.keyboard.press("Control+d");
  await expect.poll(() => objectCount(page)).toBe(before + 1);
  const box = page.getByTestId("selection-box");
  await expect.poll(async () => box.getAttribute("data-object-id")).not.toBe(STARTER_RULE);
  const copyId = await box.getAttribute("data-object-id");
  if (copyId === null) throw new Error("duplicate did not select its copy");
  expect(await objectFrame(page, copyId).count()).toBe(1);

  const copy = await selectionBox(page);
  expect(copy.x).toBeCloseTo(original.x + 12, 3);
  expect(copy.y).toBeCloseTo(original.y + 12, 3);

  // Duplicate is one AddObjects command: one undo removes the copy.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(objectFrame(page, copyId)).toHaveCount(0);

  // Delete removes the selection and one undo restores it.
  await selectObject(page, STARTER_RULE);
  await page.keyboard.press("Delete");
  await expect.poll(() => objectCount(page)).toBe(before - 1);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(0);
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);

  // Backspace is the same editing action.
  await selectObject(page, STARTER_RULE);
  await page.keyboard.press("Backspace");
  await expect.poll(() => objectCount(page)).toBe(before - 1);
  await undo(page);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("Shift+click adds to the selection and Escape clears it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  await selectObject(page, STARTER_RULE);
  await shiftClickObject(page, "title-frame");
  await expect(page.getByTestId("inspector-selection-count")).toHaveText("2 objects selected");
  await expect(page.getByTestId("selection-box")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("selection-box")).toHaveCount(0);
  await expect(page.getByTestId("inspector-selection-count")).toHaveCount(0);
  await expect(page.getByTestId("inspector")).toContainText(
    "Select an object to edit its properties.",
  );

  expect(errors).toEqual([]);
});

test("Ctrl/Cmd+S and Shift+S both download the .opub; Ctrl/Cmd+O opens the picker", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const savePromise = page.waitForEvent("download");
  await page.keyboard.press("Control+s");
  const saved = await savePromise;
  expect(saved.suggestedFilename()).toBe("Untitled.opub");
  expect(await saved.path()).not.toBeNull();

  // Documented as "no separate action": Shift+S runs the same save because the listener only
  // tests the key. This pins that documented behaviour rather than inventing a "Save as".
  const shiftedPromise = page.waitForEvent("download");
  await page.keyboard.press("Control+Shift+s");
  const shifted = await shiftedPromise;
  expect(shifted.suggestedFilename()).toBe("Untitled.opub");

  const chooserPromise = page.waitForEvent("filechooser");
  await page.keyboard.press("Control+o");
  const chooser = await chooserPromise;
  await chooser.setFiles([]);

  expect(errors).toEqual([]);
});

test("Escape closes the export dialog once its fonts are ready", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await page.getByTestId("export-open").click();
  await expect(page.getByTestId("export-dialog")).toBeVisible({ timeout: 15_000 });
  // The dialog waits for the shared font registry; give the cold-runner readiness wait headroom.
  await expect(page.getByTestId("export-submit")).toBeEnabled({ timeout: 30_000 });

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("export-dialog")).toBeHidden();

  expect(errors).toEqual([]);
});

test("Ctrl/Cmd+wheel zooms and a plain wheel pans", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const stack = page.getByTestId("page-stack");
  const panBefore = await stack.evaluate((element) => (element as HTMLElement).style.transform);

  await wheel(page, { deltaX: 40, deltaY: 60 });
  const panAfter = await stack.evaluate((element) => (element as HTMLElement).style.transform);
  expect(panAfter).not.toBe(panBefore);

  // The preset select is the one zoom readout (#465): its selected option is the percentage.
  const zoomBefore = await page.getByTestId("zoom-select").inputValue();
  await wheel(page, { deltaY: -120, ctrlKey: true });
  expect(await page.getByTestId("zoom-select").inputValue()).not.toBe(zoomBefore);

  expect(errors).toEqual([]);
});

test("the status bar zoom controls are the documented pointer-only path", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const level = page.getByTestId("zoom-select");

  await page.getByTestId("zoom-100").click();
  expect(await level.inputValue()).toBe("100");

  await page.getByTestId("zoom-in").click();
  expect(await level.inputValue()).not.toBe("100");
  await page.getByTestId("zoom-out").click();
  expect(await level.inputValue()).toBe("100");

  await page.getByTestId("zoom-fit-page").click();
  const fitted = await level.inputValue();
  expect(fitted).not.toBe("100");

  await page.getByTestId("zoom-fit-width").click();
  expect(await level.inputValue()).not.toBe(fitted);

  expect(errors).toEqual([]);
});
