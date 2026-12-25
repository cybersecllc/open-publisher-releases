import { expect, test } from "@playwright/test";

import { dismissRestorePrompt, openEditor } from "./helpers";

/**
 * Workspace theme toggle (issue #205), exercised in a real browser.
 *
 * The unit contract (`tests/web-theme.test.ts`) proves the tokens exist and clear their contrast
 * floors; this spec proves the behaviour a user gets: one click repaints the chrome immediately,
 * the choice is written to `localStorage`, and it survives a reload. Document paper is checked in
 * both themes — the whole point of the light theme is that white pages stay white.
 */
test("theme toggle switches the shell to light and persists across reloads", async ({ page }) => {
  await openEditor(page);

  const shell = page.getByTestId("app-shell");
  const toggle = page.getByTestId("theme-toggle");

  // Dark is the shipped default when nothing is stored.
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(shell).toHaveCSS("background-color", "rgb(23, 23, 23)");
  await expect(toggle).toContainText("Dark");

  await toggle.click();

  // Immediate repaint: no reload between the click and the new colours.
  await expect(shell).toHaveAttribute("data-theme", "light");
  await expect(shell).toHaveCSS("background-color", "rgb(245, 245, 245)");
  await expect(shell).toHaveCSS("color", "rgb(23, 23, 23)");
  await expect(toggle).toContainText("Light");

  // Pasteboard is the neutral grey, not the page white — the sheet must stay distinguishable.
  await expect(page.getByTestId("pasteboard")).toHaveCSS("background-color", "rgb(229, 229, 229)");
  await expect(page.getByTestId("page").first()).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  expect(await page.evaluate(() => window.localStorage.getItem("opub.theme"))).toBe("light");

  // Reload: the persisted choice is applied before the editor is ready again. The reload offers
  // "Recover your last session?" over a full-viewport backdrop, which would otherwise intercept
  // the toggle click below with `locator.click` timeouts naming the backdrop.
  await openEditor(page);
  await dismissRestorePrompt(page);
  await expect(shell).toHaveAttribute("data-theme", "light");
  await expect(shell).toHaveCSS("background-color", "rgb(245, 245, 245)");
  await expect(page.getByTestId("page").first()).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  // And the choice is symmetric: switching back persists too.
  await page.getByTestId("theme-toggle").click();
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await openEditor(page);
  await dismissRestorePrompt(page);
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(shell).toHaveCSS("background-color", "rgb(23, 23, 23)");
});
