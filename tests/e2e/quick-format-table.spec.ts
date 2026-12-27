import { expect, test, type Page } from "@playwright/test";

import { openEditor, openQuickFormatExtras, pageCanvas, selectObject } from "./editor-harness.js";

/**
 * The quick-format bar's table mode and its labelled numeric fields (#581), end to end.
 *
 * Two of the four bugs the v0.4.0 walkthrough caught are user-visible only in a browser: a selected
 * table showed nothing but the page-size chip, and the six numeric fields in text mode rendered as
 * `[0] [0] [0]` with no labels and "Mixed" clipped to "Mixec". The unit suite holds the mode rule and
 * the label table; this spec holds what a person actually sees — the bar's test ids on screen, a
 * control that grows the table, and inputs wide enough that the placeholder is not cut off.
 *
 * Retained elsewhere and not re-asserted here: `paragraph-format.spec.ts` already proves the numeric
 * fields report `data-mixed="true"` with a `Mixed` placeholder and that editing one reflows the
 * frame; the landscape half of the page-size chip is checked below against the real Tri-Fold template.
 */

const FONT_READY_CEILING_MS = 30_000;

/** The row/column count the bar prints for the selected table: `Table 3 × 3`. */
async function tableCaption(page: Page): Promise<{ rows: number; cols: number }> {
  const caption = page.getByTestId("quick-format-table").locator("span").first();
  const text = (await caption.textContent()) ?? "";
  const match = /Table\s+(\d+)\s*×\s*(\d+)/.exec(text);
  if (match === null) throw new Error(`no table caption in "${text}"`);
  return { rows: Number(match[1]), cols: Number(match[2]) };
}

/** Insert a table through the Insert menu and return the id the selection-box reports. */
async function insertTable(page: Page): Promise<string> {
  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-table").click();
  const selection = page.getByTestId("selection-box");
  await expect(selection).toBeVisible();
  const objectId = await selection.getAttribute("data-object-id");
  expect(objectId).not.toBeNull();
  return objectId as string;
}

test("a selected table offers its quick controls, and +Row is one undoable step", async ({
  page,
}) => {
  await openEditor(page);
  const tableId = await insertTable(page);

  // The regression this pins: before #581 this selection resolved to document mode, so the bar
  // showed the page-size chip and none of these controls existed in the DOM at all.
  const bar = page.getByTestId("quick-format-table");
  await expect(bar).toBeVisible();
  await expect(page.getByTestId("quick-format-page-size")).toBeHidden();

  const before = await tableCaption(page);
  expect(before.rows).toBeGreaterThan(0);

  await page.getByTestId("quick-format-table-add-row").click();
  await expect.poll(async () => (await tableCaption(page)).rows).toBe(before.rows + 1);
  await expect(pageCanvas(page, 0).locator(`g[data-object-id="${tableId}"]`)).toHaveCount(1);

  // The control dispatches one typed command, so one undo puts the grid back exactly.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await tableCaption(page)).rows).toBe(before.rows);
});

test("merging the header row is offered once and refused the second time", async ({ page }) => {
  await openEditor(page);
  await insertTable(page);

  const merge = page.getByTestId("quick-format-table-merge");
  await expect(merge).toBeVisible();
  await expect(merge).toBeEnabled();
  await merge.click();

  // A merged header cannot be merged again (the command would overlap the first span), so the bar
  // disables the control rather than leaving a click that core silently swallows.
  await expect(merge).toBeDisabled();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(merge).toBeEnabled();
});

test("every numeric field in text mode is labelled and wide enough for Mixed", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, "body-frame");
  await expect(page.getByTestId("quick-format-text")).toBeVisible();
  // Below 1500 px of window width the extras live in the bar's `More` panel (#608), still inside
  // `quick-format-text` and still carrying their visible labels — open it before measuring them.
  await openQuickFormatExtras(page);

  // The six inputs, with the visible word the shipped bar did not have, and the exact accessible
  // name each one carries. "Track" is the bar's short word for letter spacing, so the visible label
  // and the accessible name are deliberately different strings — the table below is the contract.
  const fields = [
    { testId: "quick-format-font-size", label: "Size", aria: "Font size in points" },
    { testId: "quick-format-tracking", label: "Track", aria: "Letter spacing in points" },
    { testId: "quick-format-line-height", label: "Leading", aria: "Line height" },
    {
      testId: "quick-format-space-before",
      label: "Before",
      aria: "Space before paragraph in points",
    },
    { testId: "quick-format-space-after", label: "After", aria: "Space after paragraph in points" },
    {
      testId: "quick-format-first-line-indent",
      label: "Indent",
      aria: "First-line indent in points",
    },
  ] as const;

  for (const field of fields) {
    const input = page.getByTestId(field.testId);
    await expect(input, field.testId).toBeVisible();
    // The label is painted beside the input inside the bar, so a person can tell the box from its
    // neighbour without hovering for a tooltip.
    await expect(
      page.getByTestId("quick-format-text").getByText(field.label, { exact: true }),
      `${field.label} label`,
    ).toBeVisible();
    // The accessible name is the full name, not the clipped word.
    await expect(input, field.testId).toHaveAttribute("aria-label", field.aria);
  }

  // "Mixed" clipped to "Mixec" at w-14 (56 px) — measured here rather than assumed: the placeholder
  // is 47.2 px wide at the bar's 11 px type, and Chromium's native number spinner covers ~16 px of
  // the content box. The old w-14 box left 46 px of content, narrower than the placeholder itself.
  // Assert the placeholder clears the content box minus the spinner, for every field, so a future
  // width change fails here instead of shipping "Mixec" again.
  const SPINNER_ALLOWANCE_PX = 16;
  const placeholder = await page.getByTestId(fields[0]!.testId).evaluate((el) => {
    const input = el as HTMLInputElement;
    const style = getComputedStyle(input);
    const probe = document.createElement("span");
    probe.textContent = "Mixed";
    probe.style.font = style.font;
    probe.style.letterSpacing = style.letterSpacing;
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "pre";
    document.body.append(probe);
    const textWidth = probe.getBoundingClientRect().width;
    probe.remove();
    return { textWidth, clientWidth: input.clientWidth };
  });
  // Sanity: the probe measured real text (a zero would make the comparison below vacuous).
  expect(placeholder.textWidth).toBeGreaterThan(20);
  for (const field of fields) {
    const width = await page
      .getByTestId(field.testId)
      .evaluate((el) => (el as HTMLInputElement).clientWidth);
    expect(width - SPINNER_ALLOWANCE_PX, `${field.label} content width`).toBeGreaterThanOrEqual(
      placeholder.textWidth,
    );
  }

  // The mixed placeholder still exists — this spec is about the label and the width, not about
  // making mixed values disappear.
  await expect(page.getByTestId("quick-format-space-before")).toHaveAttribute(
    "placeholder",
    "Mixed",
  );
});

test("the Tri-Fold Brochure's landscape page reads as landscape in the chip", async ({ page }) => {
  // `?templates=1` opens the picker at startup (the suite's default is to opt out of it).
  await openEditor(page, "?templates=1");
  const picker = page.getByTestId("template-picker");
  await expect(picker).toBeVisible({ timeout: FONT_READY_CEILING_MS });

  const row = page.locator('[data-testid="template-row"][data-template-id="tri-fold-brochure"]');
  await expect(row).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await row.click();
  const create = page.getByTestId("template-create");
  await expect(create).toBeEnabled({ timeout: FONT_READY_CEILING_MS });
  await create.click();
  await expect(picker).toBeHidden({ timeout: FONT_READY_CEILING_MS });

  // Nothing selected: the bar shows the document's page-design row, whose first control is the chip.
  const chip = page.getByTestId("quick-format-page-size");
  await expect(chip).toBeVisible();
  // 11 × 8.5 in is Letter turned sideways; before #581 the chip read the portrait dimensions.
  await expect(chip).toContainText("Landscape", { timeout: FONT_READY_CEILING_MS });
  await expect(chip).toContainText("11 × 8.5 in");
});
