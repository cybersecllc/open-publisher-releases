import { expect, test } from "@playwright/test";

import {
  STARTER_RULE,
  collectConsoleErrors,
  expectSelectionBoxAttrs,
  layerRow,
  objectGrabPoint,
  objectFrame,
  openEditor,
  openStudioTab,
  redo,
  selectObject,
  selectionBox,
  selectionBoxAttrs,
  undo,
} from "./editor-harness.js";

/**
 * Undo/redo symmetry (issue #30 / gate #33).
 *
 * Each test makes exactly one logical edit, then asserts the visible result of Ctrl+Z is the exact
 * pre-edit geometry and Ctrl+Shift+Z re-applies the post-edit geometry. The assertions read the
 * selection frame's SVG attributes (the geometry the canvas actually draws) and the Layers list —
 * never the store's `canUndo`/`canRedo` flags or the command history.
 *
 * A pointer drag fires one command per pointer-move; `@opub/core` coalesces a run that arrives
 * inside its 300 ms window into one history entry, so a single undo must revert the whole gesture.
 * That is the property these tests pin. The drags are driven as a single pointer-move where the
 * assertion is "exactly one undo step", because a multi-step stream straddling the window is
 * legitimately two entries and would make the assertion depend on runner speed.
 */

test("a move is one undo step and redo re-applies the identical geometry", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const before = await selectionBoxAttrs(page);
  const grab = await objectGrabPoint(page, STARTER_RULE);

  // Ctrl suppresses smart-guide snapping (Alt-drag duplicates since #272), so the committed box is exactly the pointer delta.
  //
  // One pointer-move, not a `steps` stream: `DocumentStore` coalesces consecutive move commands
  // only while they arrive inside its 300 ms window (`DEFAULT_COALESCE_WINDOW_MS`), so a stream
  // that straddles the window is two undo entries by design — on a loaded CI runner the same 8-step
  // drag restored x = 69 instead of 54, i.e. one undo reverted only the last coalesced run. The
  // e2e pins "one drag, one undo entry, identical geometry" and lets the window itself be pinned
  // where it is deterministic: `packages/core/src/commands.test.ts` (20 moves in-window coalesce).
  await page.keyboard.down("Control");
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + 40, grab.y + 24);
  await page.mouse.up();
  await page.keyboard.up("Control");

  const moved = await selectionBox(page);
  expect(moved.x).toBeCloseTo(Number(before.x) + 40, 0);
  expect(moved.y).toBeCloseTo(Number(before.y) + 24, 0);
  expect(moved.width).toBeCloseTo(Number(before.width), 3);
  expect(moved.height).toBeCloseTo(Number(before.height), 3);

  // One Ctrl+Z reverts the whole drag to the exact serialized box.
  await undo(page);
  await expectSelectionBoxAttrs(page, before);

  // Redo puts back the same committed geometry, not a re-sampled drag.
  await redo(page);
  const replayed = await selectionBox(page);
  expect(replayed.x).toBeCloseTo(moved.x, 3);
  expect(replayed.y).toBeCloseTo(moved.y, 3);
  expect(replayed.width).toBeCloseTo(moved.width, 3);
  expect(replayed.height).toBeCloseTo(moved.height, 3);

  expect(errors).toEqual([]);
});

test("a resize is one undo step and redo re-applies the identical geometry", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const before = await selectionBoxAttrs(page);
  const handle = await page.getByTestId("selection-handle-se").boundingBox();
  expect(handle).not.toBeNull();
  if (handle === null) return;

  await page.keyboard.down("Control");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  // One pointer-move, not a `steps` stream — the same reason the move test above is a single move:
  // `DocumentStore` coalesces moves only inside its 300 ms window, so an 8-step resize that straddles
  // it is two history entries and one Ctrl+Z reverts only the last run (seen on a loaded runner:
  // width 70 instead of the committed 112, and this test's undo assertion then never matches).
  await page.mouse.move(handle.x + handle.width / 2 + 48, handle.y + handle.height / 2 + 24);
  await page.mouse.up();
  await page.keyboard.up("Control");

  const resized = await selectionBox(page);
  expect(resized.x).toBeCloseTo(Number(before.x), 3);
  expect(resized.y).toBeCloseTo(Number(before.y), 3);
  expect(resized.width).toBeCloseTo(Number(before.width) + 48, 0);
  expect(resized.height).toBeCloseTo(Number(before.height) + 24, 0);

  await undo(page);
  await expectSelectionBoxAttrs(page, before);

  await redo(page);
  const replayed = await selectionBox(page);
  expect(replayed.width).toBeCloseTo(resized.width, 3);
  expect(replayed.height).toBeCloseTo(resized.height, 3);

  expect(errors).toEqual([]);
});

test("Shift-resize keeps the aspect ratio and undoes in one step", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const before = await selectionBox(page);
  const beforeRaw = await selectionBoxAttrs(page);
  const ratio = before.width / before.height;
  const handle = await page.getByTestId("selection-handle-se").boundingBox();
  expect(handle).not.toBeNull();
  if (handle === null) return;

  await page.keyboard.down("Shift");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  // Single pointer-move for the same coalescing reason: the Shift-resize must be ONE history entry
  // for its undo assertion to see the exact pre-edit box.
  await page.mouse.move(handle.x + handle.width / 2 + 64, handle.y + handle.height / 2 + 6);
  await page.mouse.up();
  await page.keyboard.up("Shift");

  const resized = await selectionBox(page);
  expect(resized.width).toBeGreaterThan(before.width + 10);
  expect(resized.height).toBeGreaterThan(before.height + 1);
  expect(resized.width / resized.height).toBeCloseTo(ratio, 2);

  await undo(page);
  await expectSelectionBoxAttrs(page, beforeRaw);

  expect(errors).toEqual([]);
});

test("a rotate commits a rotation and undo/redo restores and reapplies it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const rotation = page.getByTestId("inspector-selection-rotation");
  await expect(rotation).toHaveValue("0");

  const handle = await page.getByTestId("selection-rotate").boundingBox();
  expect(handle).not.toBeNull();
  if (handle === null) return;

  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  // One pointer-move, not a `steps` stream — same reason as the move test above: `DocumentStore`
  // coalesces consecutive rotate commands only while they arrive inside its 300 ms window, so a
  // 10-step stream on a contended runner (~40 ms per dispatched move against a busy renderer)
  // straddles it, and one Ctrl+Z then reverts only the last chunk (#539: rig reds left 19.18°).
  // The window itself is pinned where it is deterministic — `packages/core/src/commands.test.ts`.
  await page.mouse.move(handle.x + handle.width / 2 + 80, handle.y + handle.height / 2 + 40);
  await page.mouse.up();

  const rotated = await rotation.inputValue();
  expect(Number(rotated)).not.toBe(0);

  await undo(page);
  await expect(rotation).toHaveValue("0");

  await redo(page);
  await expect(rotation).toHaveValue(rotated);

  expect(errors).toEqual([]);
});

test("hiding an object (a style edit) undoes and redoes from the Layers panel", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // The Layers list lives behind its own rail tab (#269).
  await openStudioTab(page, "layers");

  const row = layerRow(page, STARTER_RULE);
  const frame = objectFrame(page, STARTER_RULE);
  await expect(row).toHaveAttribute("data-visible", "true");
  await expect(frame).toHaveCount(1);

  await row.getByTestId("layer-visibility").click();
  await expect(row).toHaveAttribute("data-visible", "false");
  // The canvas renderer drops hidden objects; the document still lists the layer.
  await expect(frame).toHaveCount(0);

  await undo(page);
  await expect(row).toHaveAttribute("data-visible", "true");
  await expect(frame).toHaveCount(1);

  await redo(page);
  await expect(row).toHaveAttribute("data-visible", "false");
  await expect(frame).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("the page zoom is only a view transform; undo history survives it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const before = await selectionBoxAttrs(page);
  const grab = await objectGrabPoint(page, STARTER_RULE);
  await page.keyboard.down("Control");
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  // One pointer-move, not a `steps` stream: the store coalesces moves only inside its 300 ms
  // window, so a five-step drag that straddles it is two history entries and one Ctrl+Z reverts
  // only the last run (observed on the rig: x = 58 instead of 54). This test is about zoom being a
  // view transform, not about the window — that is pinned in `packages/core/src/commands.test.ts`.
  await page.mouse.move(grab.x + 20, grab.y);
  await page.mouse.up();
  await page.keyboard.up("Control");

  // Zooming does not rewrite the document or the history.
  await page.getByTestId("zoom-select").selectOption("200");
  expect(await page.getByTestId("zoom-select").inputValue()).toBe("200");
  await page.getByTestId("zoom-100").click();

  await undo(page);
  await expectSelectionBoxAttrs(page, before);

  expect(errors).toEqual([]);
});
