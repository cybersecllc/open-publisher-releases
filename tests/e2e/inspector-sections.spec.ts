import { expect, test } from "@playwright/test";

import { collectConsoleErrors, openEditor } from "./helpers";

/**
 * Collapsible Inspector sections (issue #216).
 *
 * The unit tests (`tests/unit/inspector-sections.test.ts`) own the state helper; this spec owns the
 * thing a user actually does: click or key a section header and watch the panel — and its
 * `data-testid`s — leave and return, while the sections below it stay reachable.
 */
test("Inspector sections collapse and expand from pointer and keyboard", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const stylesToggle = page.getByTestId("inspector-section-toggle-styles");
  await expect(stylesToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("inspector-styles")).toBeVisible();

  await stylesToggle.click();
  await expect(stylesToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("inspector-styles")).toHaveCount(0);
  // A closed section keeps its header, so the user can bring it back.
  await expect(stylesToggle).toContainText("Styles");

  // Keyboard: a focused disclosure header toggles on Space, like any button.
  await stylesToggle.focus();
  await page.keyboard.press("Space");
  await expect(stylesToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("inspector-styles")).toBeVisible();

  // Collapsing a section never takes the sections below it off-screen.
  await page.getByTestId("inspector-section-toggle-pageNumbers").click();
  await expect(page.getByTestId("inspector-page-numbers")).toHaveCount(0);
  await expect(page.getByTestId("inspector-section-toggle-document")).toBeVisible();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 1");

  expect(errors).toEqual([]);
});
