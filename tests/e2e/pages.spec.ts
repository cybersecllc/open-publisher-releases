import { expect, test, type Page } from "@playwright/test";

import { openEditor, openViewMenu } from "./helpers";

/**
 * Pages rail and page layout UI (issue #49).
 *
 * Covered here are the parts a user actually touches: the thumbnail strip's add/duplicate/delete
 * buttons and pointer drag-reorder, keyboard reorder (per-row move buttons and ArrowUp/ArrowDown),
 * the facing-pages (spread) toggle, and pulling guides out of the rulers onto a page — moving them, deleting them, and the grid show/snap toggles. Pairing and id
 * generation are unit-tested in `tests/web-pages.test.ts`; this file proves the wiring.
 *
 * The guide tests open the editor through {@link openEditor} rather than a bare `page.goto`: the
 * page canvas only mounts once the bundled font registry has resolved, and the 5 s default that a
 * plain `goto` + `toHaveCount` gets timed out on cold runners (PR #94 Linux, PR #97 Windows) with
 * `getByTestId('page-canvas')` at 0 elements. The rulers, guides and grid all live in that same
 * font-gated tree, so every test that touches them inherits the same gate.
 */

/** Drags the thumbnail at `from` onto the thumbnail at `to` with synthetic pointer input. */
async function dragThumb(page: Page, from: number, to: number): Promise<void> {
  const source = page.getByTestId("page-thumb").nth(from);
  const target = page.getByTestId("page-thumb").nth(to);
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  expect(sourceBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  if (sourceBox === null || targetBox === null) return;

  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
}

test("pages rail adds, duplicates and deletes pages", async ({ page }) => {
  await openEditor(page);
  const thumbs = page.getByTestId("page-thumb");
  await expect(thumbs).toHaveCount(1);
  await expect(page.getByTestId("page-delete")).toBeDisabled();

  await page.getByTestId("page-add").click();
  await expect(thumbs).toHaveCount(2);
  await expect(page.getByTestId("inspector-page-index")).toHaveText("2 of 2");

  await page.getByTestId("page-duplicate").click();
  await expect(thumbs).toHaveCount(3);
  await expect(page.getByTestId("inspector-page-index")).toHaveText("3 of 3");

  await page.getByTestId("page-delete").click();
  await expect(thumbs).toHaveCount(2);
});

test("dragging a thumbnail reorders the document", async ({ page }) => {
  await openEditor(page, "?pages=4");
  const thumbs = page.getByTestId("page-thumb");
  await expect(thumbs).toHaveCount(4);

  const before = await thumbs.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-page-id")),
  );
  expect(before.every((id) => id !== null)).toBe(true);

  await dragThumb(page, 0, 2);

  const after = await thumbs.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-page-id")),
  );
  expect(after).toEqual([before[1], before[2], before[0], before[3]]);
});

test("page reorder works from the per-row buttons and the arrow keys", async ({ page }) => {
  await openEditor(page, "?pages=3");
  const thumbs = page.getByTestId("page-thumb");
  await expect(thumbs).toHaveCount(3);

  const ids = (): Promise<(string | null)[]> =>
    thumbs.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-page-id")),
    );
  const before = await ids();
  expect(before.every((id) => id !== null)).toBe(true);

  // The buttons report the row they belong to, and the outermost arrows are disabled.
  await expect(page.getByRole("button", { name: "Move page 1 up" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Move page 3 down" })).toBeDisabled();

  // Move page 1 down with its button: one reorder, and focus stays with that page's controls. The
  // row's *label* changes when the page moves (it is index-based), so focus is asserted by the page
  // id the button carries — `data-move-page-id` is what survived the move.
  const movedPageId = before[0];
  expect(movedPageId).not.toBeNull();
  await page.getByRole("button", { name: "Move page 1 down" }).click();
  await expect.poll(ids).toEqual([before[1], before[0], before[2]]);
  await expect(
    page.locator(`[data-move-page-id="${movedPageId}"][data-move-direction="down"]`),
  ).toBeFocused();

  // ArrowDown on the focused row moves the same page back: the keyboard path is not a second mode.
  await thumbs.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(ids).toEqual(before);
  await expect(thumbs.nth(1)).toBeFocused();
});

test("the spread toggle pairs pages 2–3 and 4–5 on shared rows", async ({ page }) => {
  await openEditor(page, "?pages=5");
  const stack = page.getByTestId("page-stack");
  await expect(stack).toHaveAttribute("data-spreads", "false");

  await openViewMenu(page);
  await page.getByTestId("toggle-spreads").click();
  await expect(page.getByTestId("toggle-spreads")).toHaveAttribute("aria-pressed", "true");
  await expect(stack).toHaveAttribute("data-spreads", "true");

  const boxes = await page
    .getByTestId("page")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
  expect(boxes).toHaveLength(5);

  // Page 1 alone on the right: page 2 starts to its left.
  expect(boxes[0]!.x).toBeGreaterThan(boxes[1]!.x);

  // [2,3] share a row; [4,5] share the next one.
  expect(Math.abs(boxes[1]!.y - boxes[2]!.y)).toBeLessThanOrEqual(1);
  expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x);
  expect(Math.abs(boxes[3]!.y - boxes[4]!.y)).toBeLessThanOrEqual(1);
  expect(boxes[3]!.x).toBeLessThan(boxes[4]!.x);
  expect(boxes[3]!.y).toBeGreaterThan(boxes[1]!.y);
});

test("dragging from a ruler creates a guide that can be moved and deleted", async ({ page }) => {
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const ruler = page.getByTestId("ruler-x");
  const rulerBox = await ruler.boundingBox();
  const boardBox = await page.getByTestId("pasteboard").boundingBox();
  expect(rulerBox).not.toBeNull();
  expect(boardBox).not.toBeNull();
  if (rulerBox === null || boardBox === null) return;

  // Pull a guide out of the horizontal ruler. Count the existing guides BEFORE the drag: the
  // starter document already ships one (`guide-centre`), and reading the count afterwards would
  // include the guide this drag is about to create. Wait for the starter guide first — `count()` is
  // a one-shot read, so counting before the guides have painted would make `baseline` 0 and the
  // `baseline + 1` assertion would then expect the wrong total.
  const guides = page.getByTestId("guide-line");
  await expect(page.locator('[data-guide-id="guide-centre"]')).toBeVisible();
  const baseline = await guides.count();
  const startX = rulerBox.x + 120;
  const startY = rulerBox.y + rulerBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 40, startY + 20, { steps: 5 });
  await page.mouse.up();

  await expect(guides).toHaveCount(baseline + 1);
  const guide = guides.last();
  await expect(guide).toHaveAttribute("data-guide-axis", "x");
  const position = Number(await guide.getAttribute("data-position"));
  expect(position).toBeGreaterThanOrEqual(0);
  expect(position).toBeLessThanOrEqual(612);

  // Drag the guide horizontally; it follows the pointer.
  let box = await guide.boundingBox();
  expect(box).not.toBeNull();
  if (box === null) return;
  const dragY = Math.min(Math.max(box.y + 40, boardBox.y + 20), boardBox.y + boardBox.height - 20);
  await page.mouse.move(box.x + 2, dragY);
  await page.mouse.down();
  await page.mouse.move(box.x + 82, dragY, { steps: 6 });
  await page.mouse.up();

  await expect(guides).toHaveCount(baseline + 1);
  const moved = Number(await guide.getAttribute("data-position"));
  expect(moved).toBeGreaterThan(position + 20);

  // Double-click deletes it.
  box = await guide.boundingBox();
  expect(box).not.toBeNull();
  if (box === null) return;
  await page.mouse.dblclick(box.x + 2, dragY);
  await expect(guides).toHaveCount(baseline);
});

test("grid and snap toggles show the grid and snap a new guide", async ({ page }) => {
  await openEditor(page);
  await expect(page.getByTestId("page-grid")).toHaveCount(0);

  await openViewMenu(page);
  await page.getByTestId("toggle-grid").click();
  await expect(page.getByTestId("toggle-grid")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("page-grid")).toHaveCount(1);
  await expect(page.getByTestId("page-grid")).toHaveAttribute("data-grid-pt", "18");

  await page.getByTestId("toggle-snap-grid").click();
  await expect(page.getByTestId("toggle-snap-grid")).toHaveAttribute("aria-pressed", "true");

  const rulerBox = await page.getByTestId("ruler-x").boundingBox();
  expect(rulerBox).not.toBeNull();
  if (rulerBox === null) return;
  // Baseline before the drag — the starter document's `guide-centre` is already in the DOM; wait for
  // it because `count()` does not retry.
  const guides = page.getByTestId("guide-line");
  await expect(page.locator('[data-guide-id="guide-centre"]')).toBeVisible();
  const baseline = await guides.count();
  await page.mouse.move(rulerBox.x + 173, rulerBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(rulerBox.x + 180, rulerBox.y + 10, { steps: 4 });
  await page.mouse.up();

  await expect(guides).toHaveCount(baseline + 1);
  const position = Number(await guides.last().getAttribute("data-position"));
  expect(position % 18).toBe(0);
});
