import { expect, test } from "@playwright/test";

import { dismissRestorePrompt, openEditor } from "./helpers";

/**
 * Workspace theme toggle (issue #205), exercised in a real browser.
 *
 * The unit contract (`tests/web-theme.test.ts`) proves the tokens exist and clear their contrast
 * floors; this spec proves the behaviour a user gets: one click repaints the chrome immediately,
 * the choice is written to `localStorage`, and it survives a reload. Document paper is checked in
 * both themes — the whole point of the light theme is that white pages stay white.
 *
 * Since #586 a fresh install opens in Light Mode and the dark pasteboard is `#1f2125`; the dark
 * expectations below are the new defaults, not the old ones.
 */
test("theme toggle switches the shell to light and persists across reloads", async ({ page }) => {
  await openEditor(page);

  const shell = page.getByTestId("app-shell");
  const toggle = page.getByTestId("theme-toggle");

  // Light is the default when nothing is stored — changed on purpose in #586.
  await expect(shell).toHaveAttribute("data-theme", "light");
  await expect(shell).toHaveCSS("background-color", "rgb(245, 245, 245)");
  await expect(toggle).toContainText("Light");

  // Pasteboard is the neutral grey, not the page white — the sheet must stay distinguishable.
  await expect(page.getByTestId("pasteboard")).toHaveCSS("background-color", "rgb(229, 229, 229)");
  await expect(page.getByTestId("page").first()).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  await toggle.click();

  // Immediate repaint: no reload between the click and the new colours.
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(shell).toHaveCSS("background-color", "rgb(23, 23, 23)");
  await expect(shell).toHaveCSS("color", "rgb(245, 245, 245)");
  await expect(toggle).toContainText("Dark");
  // The softened dark pasteboard (#586): one step off neutral-950's near-black.
  await expect(page.getByTestId("pasteboard")).toHaveCSS("background-color", "rgb(31, 33, 37)");
  await expect(page.getByTestId("page").first()).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  expect(await page.evaluate(() => window.localStorage.getItem("opub.theme"))).toBe("dark");

  // Reload: the persisted choice is applied before the editor is ready again. The reload offers
  // "Recover your last session?" over a full-viewport backdrop, which would otherwise intercept
  // the toggle click below with `locator.click` timeouts naming the backdrop.
  await openEditor(page);
  await dismissRestorePrompt(page);
  await expect(shell).toHaveAttribute("data-theme", "dark");
  await expect(shell).toHaveCSS("background-color", "rgb(23, 23, 23)");
  await expect(page.getByTestId("page").first()).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  // And the choice is symmetric: switching back persists too.
  await page.getByTestId("theme-toggle").click();
  await expect(shell).toHaveAttribute("data-theme", "light");
  await openEditor(page);
  await dismissRestorePrompt(page);
  await expect(shell).toHaveAttribute("data-theme", "light");
  await expect(shell).toHaveCSS("background-color", "rgb(245, 245, 245)");
});
