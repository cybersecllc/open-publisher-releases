import { expect, test } from "@playwright/test";

import { objectCount, openEditor, pageCanvas, panPasteboard, undo } from "./editor-harness";

/** Points are page points at 100 % zoom, with page 2's top-left panned 32 px inside the pasteboard. */
const PAGE_INSET_PX = 32;

/**
 * Find & Replace (#480, M8.4) — the UI half, proved end to end.
 *
 * The pure matching and rewriting is unit-tested in `packages/core/src/findReplace.test.ts`; this
 * spec proves the wiring a user touches: `Ctrl/Cmd+F` opens the dialog, the counter agrees with the
 * document, `Next` actually moves the view to the page that paints the match, and a `Replace all`
 * spanning two pages is ONE undo step — a single `Ctrl+Z` puts every replaced string back.
 *
 * The second page gets its own text frame (draw mode on page 2, then typing into it) so the two
 * matches live in different stories on different pages; duplicating page 1 would just paint the same
 * story twice and produce one match.
 */
test("find & replace counts matches, jumps across pages and undoes Replace all in one step", async ({
  page,
}) => {
  await openEditor(page, "?pages=2");
  await expect(page.getByTestId("page-thumb")).toHaveCount(2);
  await page.getByTestId("zoom-100").click();

  // Page 2: draw a text frame and type a second "text" into it.
  await page.getByTestId("page-thumb").nth(1).click();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("2 of 2");

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-text").click();
  await expect(page.getByTestId("draw-mode")).toBeVisible();

  // Page 2's top starts below the clipped pasteboard, so a drag at its raw document position hits
  // nothing and draws no frame; pan it to the pasteboard's 32 px inset first, the setup
  // `draw-mode.spec.ts` uses. Left-drag selects/marquees since #25 — draw mode is the one gesture
  // that creates a frame, and it needs the points on screen.
  const board = await page.getByTestId("pasteboard").boundingBox();
  const second = await pageCanvas(page, 1).boundingBox();
  expect(board).not.toBeNull();
  expect(second).not.toBeNull();
  if (board === null || second === null) return;
  await panPasteboard(page, {
    x: board.x + PAGE_INSET_PX - second.x,
    y: board.y + PAGE_INSET_PX - second.y,
  });

  const before = await objectCount(page, 1);
  const start = { x: board.x + PAGE_INSET_PX + 80, y: board.y + PAGE_INSET_PX + 120 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 240, start.y + 90, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => objectCount(page, 1)).toBe(before + 1);
  await expect(page.getByTestId("selection-box")).toBeVisible();

  const pane = page.getByTestId("page").nth(1);
  await pane.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });
  await page.keyboard.type("Second page text.");
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-editing="true"]')).toHaveCount(0);

  // Mod+F from the canvas opens the non-modal dialog and counts both pages' matches.
  await pane.focus();
  await page.keyboard.press("Control+f");
  const dialog = page.getByTestId("find-replace");
  await expect(dialog).toBeVisible();
  const find = page.getByTestId("find-input");
  await expect(find).toBeFocused();
  await find.fill("text");
  await expect(page.getByTestId("find-counter")).toHaveText("1 of 2");

  // Next reaches the match on page 2 and jumps the view there; Prev comes back.
  await page.getByTestId("find-next").click();
  await expect(page.getByTestId("find-counter")).toHaveText("2 of 2");
  // A found match is selected, so the Inspector opens on its object tab; the page index lives on the
  // Page tab, which #584 keeps available in every context (document-level, not object-level).
  await page.getByTestId("inspector-tab-page").click();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("2 of 2");
  await expect(page.getByTestId("selection-box")).toBeVisible();

  await page.getByTestId("find-prev").click();
  await expect(page.getByTestId("find-counter")).toHaveText("1 of 2");
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 2");

  // Replace every match with "TEXT". Case-sensitive afterwards, so the counter drops to zero — the
  // two occurrences really are gone from both stories.
  await page.getByTestId("find-case").click();
  await expect(page.getByTestId("find-case")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("replace-input").fill("TEXT");
  await page.getByTestId("find-replace-all").click();
  await expect(page.getByTestId("find-status")).toHaveText("Replaced 2 occurrences.");
  await expect(page.getByTestId("find-counter")).toHaveText("0 of 0");

  // Escape closes the dialog and hands focus back to the page pane.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("page").first()).toBeFocused();

  // ONE Ctrl+Z — the batch entry — restores both pages' text.
  await undo(page);
  await page.keyboard.press("Control+f");
  await expect(dialog).toBeVisible();
  await page.getByTestId("find-input").fill("text");
  await expect(page.getByTestId("find-counter")).toHaveText("1 of 2");
});
