import { expect, test, type Locator, type Page } from "@playwright/test";

import { openEditor, selectObject, undo } from "./editor-harness";

/**
 * Soft drop shadows (issue #223).
 *
 * The shadow is editor paint, not layout: the layout engine never sees it, so the assertion reads
 * the *canvas* — the painted element carries a `filter="url(#…)"` reference when the object has a
 * shadow and none at all when it does not. Choosing a preset must be exactly one undo step, which is
 * what the second half proves.
 *
 * `accent-rule` is the starter document's filled rule (a solid rect), so it paints a body to cast a
 * shadow from. A shape opens the `Style` tab (#584), where Shadow is a collapsed disclosure until
 * the object actually carries one — so the spec expands it before reaching for a control, and
 * re-expands it after the undo that takes the shadow away again.
 */

/** The painted rectangle of the starter's rule — the element the canvas puts `filter` on. */
function accentRule(page: Page): Locator {
  return page.locator('[data-testid="page-canvas"] rect[data-object-id="accent-rule"]');
}

test("a shadow preset paints a filter on the canvas and undoes in one step", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, "accent-rule");

  // A shape selects into Style | Arrange, and Shadow starts collapsed because it has no shadow.
  await expect(page.getByTestId("inspector-tab-style")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tabpanel-style")).toBeVisible();
  const shadowToggle = page.getByTestId("inspector-section-toggle-shadow");
  await expect(shadowToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("inspector-shadow")).toHaveCount(0);

  await shadowToggle.click();
  await expect(shadowToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("inspector-shadow")).toBeVisible();

  const rule = accentRule(page);
  await expect(rule).toHaveCount(1);
  // No filter attribute at all before the edit: an object without a shadow paints bare.
  expect(await rule.getAttribute("filter")).toBeNull();

  await page.getByTestId("shadow-preset").selectOption("medium");
  // The canvas repaints from the document: the element now references a `<defs>` filter.
  await expect(rule).toHaveAttribute("filter", /^url\(#shadow-\d+\)$/);
  // The preset lands in the document, so the Inspector reads it back as the same preset.
  await expect(page.getByTestId("shadow-preset")).toHaveValue("medium");

  // One undo restores the document exactly: the filter is gone, not merely reduced.
  await undo(page);
  expect(await rule.getAttribute("filter")).toBeNull();
  // The shadow is gone from the document, so its disclosure is back to collapsed (#584).
  await expect(page.getByTestId("inspector-section-toggle-shadow")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.getByTestId("inspector-section-toggle-shadow").click();
  await expect(page.getByTestId("shadow-preset")).toHaveValue("none");
});
