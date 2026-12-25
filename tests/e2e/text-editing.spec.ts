import { expect, test, type Page } from "@playwright/test";

/**
 * Canvas text editing (issue #28): double-click enters a frame, the caret is drawn from the layout,
 * typing edits through the command engine, and Escape commits while the edited frame's painted
 * glyphs stay hidden for the duration of the session.
 *
 * CI runs this (the local host may not have a browser installed); the unit tests in
 * `tests/unit/text-editing.test.ts` cover the geometry deterministically.
 */

async function collectConsoleErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}

test("double-click edits a text frame with a layout-placed caret and commits on Escape", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await page.goto("/?templates=0");
  // Loading the 28 bundled faces is the slowest step on a cold runner, and there is no layout (and
  // no registry to place a caret from) until it resolves. Give this ONE readiness wait headroom,
  // as the smoke and export specs do; the assertion itself is unchanged.
  await expect(page.getByTestId("font-status")).toHaveText("Fonts ready: 28 faces", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible();

  // Target a *page-owned* text frame by id, not the first text-bearing group on the canvas: the
  // master page's objects are painted before the page's own (`paintOrderObjects` prepends them), so
  // `g[data-object-id]:has(text)`.first() is the master footer. `PageCanvas` only hit-tests
  // `page.objects`, so double-clicking master furniture correctly opens nothing — the spec was
  // clicking the wrong element, not the overlay missing its testid. `body-frame` is the starter
  // document's own multi-line story (same ids `tests/web-layout-wiring.test.ts` uses).
  const textObject = page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
  await expect(textObject).toHaveCount(1);
  const box = await textObject.boundingBox();
  expect(box).not.toBeNull();
  const originalText = (await textObject.textContent()) ?? "";
  expect(originalText.length).toBeGreaterThan(0);

  const x = (box?.x ?? 0) + (box?.width ?? 0) / 2;
  const y = (box?.y ?? 0) + Math.min((box?.height ?? 0) / 2, 8);
  await page.mouse.dblclick(x, y);

  const input = page.getByTestId("text-edit-input");
  // The overlay mounts only once the shared font registry has resolved and the frame has a layout;
  // on a loaded Windows runner that readiness can pass the default 5 s. The assertion is unchanged.
  await expect(input).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("text-caret")).toBeVisible();
  // The edited frame's painted glyphs are hidden; the overlay draws them instead.
  await expect(page.locator('[data-editing="true"]')).toHaveCount(1);
  await expect(textObject).toHaveAttribute("data-editing", "true");
  await expect(page.getByTestId("text-edit-paint")).toBeVisible();
  // The edited frame stays visible while its selection chrome is hidden (#181).
  await expect(page.getByTestId("text-edit-frame-outline")).toBeVisible();

  // Typing edits the draft; the caret stays layout-driven.
  const before = await input.inputValue();
  await page.keyboard.type("Z");
  await expect(input).toHaveValue(/Z/);

  // Shift+Arrow selects, and the selection is painted from the layout.
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect(page.getByTestId("text-selection-rect").first()).toBeVisible();

  // Escape commits and ends the session.
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(page.locator('[data-editing="true"]')).toHaveCount(0);

  // One undo reverts the whole (coalesced) typing burst.
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => (await textObject.textContent()) ?? "")
    .toContain(originalText.trim());
  expect(before.length).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});
