import { expect, test } from "@playwright/test";

import { objectFrame, selectObject } from "./editor-harness";
import { collectConsoleErrors, openEditor } from "./helpers";

/**
 * Collapsible Inspector sections (issue #216) and context tabs (issue #584).
 *
 * The unit tests (`tests/unit/inspector-sections.test.ts`, `tests/unit/inspector-tabs.test.ts`) own
 * the state helpers; this spec owns the thing a user actually does: click or key a section header
 * and watch the panel — and its `data-testid`s — leave and return, while the sections below it stay
 * reachable. Since #584 the Inspector only mounts the groups of the *active* tab, so every section
 * check switches to the tab that owns it first: Page numbers and Document live on `Page`, Styles on
 * `Design`, and a selected text frame splits into `Text` (paragraph/character) and `Frame`
 * (geometry/fill/appearance).
 */

/** A raw id (§ `body-frame`) or any UUID must never reach the friendly header (#584). */
const RAW_ID = /body-frame/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** The empty-context sentence the Inspector shows when nothing is selected. */
const SELECT_PLACEHOLDER = "Select an object to edit its properties.";

test("Inspector sections collapse and expand from pointer and keyboard", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // Nothing is selected on open: the header says so, and the tab set is Page | Design (#584).
  const header = page.getByTestId("inspector-object-label");
  await expect(header).toHaveText(SELECT_PLACEHOLDER);
  await expect(page.getByTestId("inspector-tab-page")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tab-design")).toHaveAttribute("aria-selected", "false");
  await expect(page.getByTestId("inspector-tabpanel-page")).toBeVisible();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 1");

  // Styles belongs to the Design tab: it is not mounted while Page is showing.
  await expect(page.getByTestId("inspector-section-toggle-styles")).toHaveCount(0);
  await expect(page.getByTestId("inspector-styles")).toHaveCount(0);

  await page.getByTestId("inspector-tab-design").click();
  await expect(page.getByTestId("inspector-tab-design")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tab-page")).toHaveAttribute("aria-selected", "false");
  await expect(page.getByTestId("inspector-tabpanel-design")).toBeVisible();
  // Switching tabs changes the visible sections: the Page panel left with its tab.
  await expect(page.getByTestId("inspector-page-index")).toHaveCount(0);
  await expect(page.getByTestId("inspector-tabpanel-page")).toHaveCount(0);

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

  // Back to Page for the document groups.
  await page.getByTestId("inspector-tab-page").click();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 1");

  // Collapsing a section never takes the sections below it off-screen.
  await page.getByTestId("inspector-section-toggle-pageNumbers").click();
  await expect(page.getByTestId("inspector-page-numbers")).toHaveCount(0);
  await expect(page.getByTestId("inspector-section-toggle-document")).toBeVisible();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("1 of 1");

  // A tab switch unmounts the other panel but leaves every section's open state alone (#216).
  await page.getByTestId("inspector-tab-design").click();
  await expect(page.getByTestId("inspector-section-toggle-styles")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(page.getByTestId("inspector-styles")).toBeVisible();
  await page.getByTestId("inspector-tab-page").click();
  await expect(page.getByTestId("inspector-page-numbers")).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("a text frame opens the Text tab with a friendly header and keeps it while editing", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await selectObject(page, "body-frame");

  // (b) The header is the frame's friendly label — a Text: “…” snippet, never the raw id.
  const header = page.getByTestId("inspector-object-label");
  await expect(header).toHaveText(/^Text: “[^”]+”$/);
  await expect(header).toContainText("Start typing to make this page");
  await expect(header).not.toHaveText(RAW_ID);
  await expect(header).not.toHaveText(UUID);

  // (a) A text frame offers Text | Frame | Arrange, and Text is the one showing.
  for (const id of ["text", "frame", "arrange"]) {
    await expect(page.getByTestId(`inspector-tab-${id}`)).toBeVisible();
  }
  await expect(page.getByTestId("inspector-tab-text")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tabpanel-text")).toBeVisible();
  await expect(page.getByTestId("inspector-paragraph")).toBeVisible();
  await expect(page.getByTestId("inspector-character")).toBeVisible();
  // Frame's groups are not mounted while Text is showing.
  await expect(page.getByTestId("inspector-geometry")).toHaveCount(0);

  // Switching tabs changes the visible sections.
  await page.getByTestId("inspector-tab-frame").click();
  await expect(page.getByTestId("inspector-tab-frame")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tabpanel-frame")).toBeVisible();
  await expect(page.getByTestId("inspector-geometry")).toBeVisible();
  await expect(page.getByTestId("inspector-fill")).toBeVisible();
  await expect(page.getByTestId("inspector-paragraph")).toHaveCount(0);
  await expect(page.getByTestId("inspector-character")).toHaveCount(0);

  await page.getByTestId("inspector-tab-text").click();
  await expect(page.getByTestId("inspector-paragraph")).toBeVisible();
  await expect(page.getByTestId("inspector-geometry")).toHaveCount(0);

  // (c) An inline edit keeps the frame's panels: double-click enters the frame and the Inspector
  // still names it instead of falling back to the "select an object" placeholder.
  const frame = objectFrame(page, "body-frame").first();
  const box = await frame.boundingBox();
  expect(box, "the body frame has a painted bounding box").not.toBeNull();
  if (box === null) throw new Error("the body frame has no bounding box");
  await page.mouse.dblclick(box.x + box.width / 2, box.y + Math.min(box.height / 2, 8));

  await expect(page.getByTestId("text-edit-input")).toBeVisible({ timeout: 30_000 });
  await expect(header).toHaveText(/^Text: “[^”]+”$/);
  await expect(header).not.toHaveText(SELECT_PLACEHOLDER);
  await expect(page.getByText(SELECT_PLACEHOLDER)).toHaveCount(0);
  await expect(page.getByTestId("inspector-tab-text")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-paragraph")).toBeVisible();

  // Escape commits and ends the session.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("text-edit-input")).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("a table object offers Table | Arrange and no separate Style tab", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-table").click();
  await expect(page.getByTestId("selection-box")).toBeVisible();

  await expect(page.getByTestId("inspector-object-label")).toHaveText(/^Table \d+×\d+$/);
  await expect(page.getByTestId("inspector-tab-table")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("inspector-tab-arrange")).toBeVisible();
  // Table appearance lives in TableInspector, so there is no Style tab for a table (#584).
  await expect(page.getByTestId("inspector-tab-style")).toHaveCount(0);

  await expect(page.getByTestId("inspector-tabpanel-table")).toBeVisible();
  await expect(page.getByTestId("inspector-table")).toBeVisible();
  await expect(page.getByTestId("inspector-geometry")).toBeVisible();

  await page.getByTestId("inspector-tab-arrange").click();
  await expect(page.getByTestId("inspector-tabpanel-arrange")).toBeVisible();
  await expect(page.getByTestId("inspector-arrange")).toBeVisible();
  await expect(page.getByTestId("inspector-table")).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("every text-context tab label fits inside the 256px inspector", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1366, height: 768 });
  await openEditor(page);
  await selectObject(page, "body-frame");

  const aside = page.getByTestId("inspector");
  const asideBox = await aside.boundingBox();
  expect(asideBox, "the inspector has a bounding box").not.toBeNull();
  if (asideBox === null) throw new Error("the inspector has no bounding box");

  // Text | Frame | Arrange | Page | Design: all five labels must stay legible inside the aside.
  const tabs = page.locator('[data-testid="inspector-tabs"] [role="tab"]');
  await expect(tabs).toHaveCount(5);
  for (let index = 0; index < (await tabs.count()); index += 1) {
    const tab = tabs.nth(index);
    const box = await tab.boundingBox();
    expect(box, `tab ${index} has a bounding box`).not.toBeNull();
    if (box === null) throw new Error(`tab ${index} has no bounding box`);
    expect(
      box.x + box.width,
      `tab ${index} right edge stays inside the inspector`,
    ).toBeLessThanOrEqual(asideBox.x + asideBox.width + 1);
    const widths = await tab.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(widths.scrollWidth, `tab ${index} label is not clipped`).toBeLessThanOrEqual(
      widths.clientWidth + 1,
    );
  }

  expect(errors).toEqual([]);
});
