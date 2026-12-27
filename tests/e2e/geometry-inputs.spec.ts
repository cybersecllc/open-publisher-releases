import { expect, test } from "@playwright/test";

import {
  collectConsoleErrors,
  objectFrame,
  openEditor,
  selectObject,
  selectionBox,
  selectionBoxAttrs,
  undo,
} from "./editor-harness";

/**
 * Editable geometry (issue #186): X, Y, Width, Height and Rotation are numeric inputs in the
 * document's display unit, and each committed edit is one undoable `SetObjectGeometry`.
 *
 * The assertions read what the user sees — the selection frame's committed geometry and the
 * rendered object's box — never the store. The starter rule is 64 × 6 pt at (54, 54) and the
 * starter document displays inches, so typing a width of `2` must commit exactly 144 pt.
 */

const STARTER_RULE = "accent-rule";
const STARTER_RULE_WIDTH_PT = 64;

test("typing a width in inches resizes the shape, and one undo restores it", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  // The block speaks the document's display unit — inches for the starter document.
  await expect(page.getByTestId("inspector-geometry")).toHaveAttribute("data-unit", "in");

  const frame = objectFrame(page, STARTER_RULE);
  const beforeRaw = await selectionBoxAttrs(page);
  const before = await selectionBox(page);
  expect(before.width).toBeCloseTo(STARTER_RULE_WIDTH_PT, 3);
  const beforeFrameBox = await frame.boundingBox();
  expect(beforeFrameBox).not.toBeNull();

  const width = page.getByTestId("inspector-selection-width");
  await expect(width).toBeEnabled();
  await expect(width).toHaveValue("0.889"); // 64 pt in inches

  // Enter commits the draft as one command and releases focus back to the app.
  await width.fill("2");
  await width.press("Enter");

  // The committed document width is 2 in = 144 pt, which the selection frame re-reads.
  await expect
    .poll(async () => Number(await page.getByTestId("selection-box").getAttribute("width")))
    .toBeCloseTo(144, 3);
  await expect(width).toHaveValue("2");

  // The rendered canvas really grew: the rule's painted box is now 2.25× its old width.
  const afterFrameBox = await objectFrame(page, STARTER_RULE).boundingBox();
  expect(afterFrameBox).not.toBeNull();
  if (beforeFrameBox === null || afterFrameBox === null) return;
  expect(afterFrameBox.width / beforeFrameBox.width).toBeCloseTo(144 / STARTER_RULE_WIDTH_PT, 1);
  // Height is untouched: width and height are separate fields of the one command.
  await expect(page.getByTestId("inspector-selection-height")).toHaveValue("0.083");

  // One undo restores the previous width exactly — the edit was a single history entry.
  await undo(page);
  await expect
    .poll(async () => Number(await page.getByTestId("selection-box").getAttribute("width")))
    .toBeCloseTo(STARTER_RULE_WIDTH_PT, 3);
  await expect(page.getByTestId("inspector-selection-width")).toHaveValue("0.889");
  expect(await selectionBoxAttrs(page)).toEqual(beforeRaw);

  expect(errors).toEqual([]);
});

test("a locked object's geometry inputs are disabled and the edit is refused", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, STARTER_RULE);

  // Lock lives on the Arrange tab (#584); the geometry inputs it disables live on Style.
  await page.getByTestId("inspector-tab-arrange").click();
  await page.getByTestId("arrange-lock").click();
  await expect(page.getByTestId("arrange-lock")).toHaveText("Unlock");

  await page.getByTestId("inspector-tab-style").click();
  for (const field of ["x", "y", "width", "height", "rotation"]) {
    await expect(page.getByTestId(`inspector-selection-${field}`)).toBeDisabled();
  }
  await expect(page.getByTestId("inspector-geometry-locked")).toBeVisible();

  // Nothing was dispatched by the disabled fields: the geometry is exactly where it started.
  const box = await selectionBox(page);
  expect(box.width).toBeCloseTo(STARTER_RULE_WIDTH_PT, 3);
  expect(box.x).toBeCloseTo(54, 3);
});
