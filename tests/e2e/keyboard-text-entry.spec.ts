import { expect, test } from "@playwright/test";

import { objectGrabPoint } from "./editor-harness.js";

/**
 * Keyboard entry into canvas text editing (#40, audit items A8/A15).
 *
 * Before this, the text-editing overlay was reachable only by double-clicking a frame, so a
 * keyboard-only user could not type into one, and committing left focus on `document.body` so the
 * next Tab restarted at the skip link. The rule for which frame may be edited lives in
 * `apps/web/src/editing/textEditEntry.ts` (covered by `tests/unit/text-edit-entry.test.ts`); this
 * spec proves the user-visible behaviour: select a frame, press Enter on the focused page, type,
 * Escape, and the page pane holds focus again.
 */
test("Enter opens the selected text frame for typing and Escape returns focus to the page", async ({
  page,
}) => {
  await page.goto("/?templates=0");
  await expect(page.getByTestId("font-status")).toHaveText("Fonts ready: 28 faces", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible();

  // The starter document's own multi-line story — not the master footer, which paints first but is
  // not edited in place (`PageCanvas` hit-tests `page.objects` only).
  const textObject = page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
  await expect(textObject).toHaveCount(1);

  // One click selects the frame; selection is what the keyboard entry acts on. The point comes from
  // `objectGrabPoint` rather than the box's top edge: the starter document ships a ruler guide that
  // paints above the pages, and #185 shortened the starter copy until this frame's old `top + 8`
  // point landed on that guide — the press started a guide drag and nothing was selected.
  const grab = await objectGrabPoint(page, "body-frame");
  await page.mouse.click(grab.x, grab.y);
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-object-id", "body-frame");

  // Focus the page pane itself (a tab stop) and press Enter — the double-click's job, no pointer.
  const pane = page.getByTestId("page").first();
  await pane.focus();
  await page.keyboard.press("Enter");

  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-editing="true"]')).toHaveCount(1);

  // Typing reaches the command engine through the overlay, same as the double-click path.
  await page.keyboard.type("Hi");
  await expect(input).toContainText("Hi");

  // Escape commits and focus goes back to the page pane, not `document.body` (#40, A15).
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-editing="true"]')).toHaveCount(0);
  await expect(pane).toBeFocused();
});
