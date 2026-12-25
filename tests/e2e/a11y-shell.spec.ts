import { expect, test } from "@playwright/test";

import { collectConsoleErrors, openEditor } from "./helpers";

/**
 * Shell accessibility contract (#40, A1–A4), asserted in a real browser.
 *
 * `tests/a11y-shell.test.ts` reads the source for the same claims; this spec proves the shipped
 * accessibility tree: the document's name is the one page heading, every landmark reports a name,
 * and the skip link is the first focus stop and lands focus in the canvas container rather than the
 * toolbar. The skip-link target is the focusable `<main>` (`tabIndex={-1}`) that wraps the
 * pasteboard, so activating it puts keyboard focus on the surface a user came for.
 *
 * The focus-ring computation for the skip link lives in `editor-shell.spec.ts`; A4's single authored
 * rule is enforced at source level in `tests/a11y-shell.test.ts` so no component can shadow it.
 */

test("the document heading and every landmark expose their names", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // The one h1 names the open document, not the product. The toolbar paints the same title, so the
  // heading is visually hidden (sr-only) and the two values must not drift.
  const documentTitle = (await page.getByTestId("document-title").textContent())?.trim();
  expect(documentTitle).toBeTruthy();
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveText(documentTitle!);
  await expect(heading).toHaveAccessibleName(documentTitle!);
  await expect(heading).toHaveClass(/\bsr-only\b/);

  // Aria snapshot of the shell's landmark set in DOM order. Partial matching means the panels'
  // contents are not pinned here — only the roles and names that make each landmark navigable.
  await expect(page.getByTestId("app-shell")).toMatchAriaSnapshot(`
    - heading [level=1]
    - link "Skip to canvas"
    - banner "Toolbar"
    - navigation "Studio"
    - region "Pages studio drawer":
      - complementary "Pages"
    - main "Canvas"
    - complementary "Inspector"
    - contentinfo "Status bar"
  `);

  // Every landmark reports an accessible name, not just a role.
  await expect(page.getByRole("banner")).toHaveAccessibleName("Toolbar");
  await expect(page.getByRole("navigation")).toHaveAccessibleName("Studio");
  await expect(page.getByRole("main")).toHaveAccessibleName("Canvas");
  await expect(page.getByTestId("pages-rail")).toHaveAccessibleName("Pages");
  await expect(page.getByTestId("inspector")).toHaveAccessibleName("Inspector");
  await expect(page.getByRole("contentinfo")).toHaveAccessibleName("Status bar");

  expect(errors).toEqual([]);
});

test("the skip link is the first tab stop and focuses the canvas container", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // Off-screen until focused: it must not cover the toolbar for pointer users.
  const skip = page.getByTestId("skip-link");
  await expect(skip).not.toBeInViewport();

  // One Tab from an untouched page lands on it — nothing may precede it in the tab order.
  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();

  await page.keyboard.press("Enter");
  const canvas = page.locator("#opub-main");
  await expect(canvas).toBeFocused();
  // The focused region really is the canvas container, not a lookalike.
  await expect(canvas.getByTestId("pasteboard")).toBeVisible();

  expect(errors).toEqual([]);
});
