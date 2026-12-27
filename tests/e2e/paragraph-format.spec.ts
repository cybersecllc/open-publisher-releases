import { expect, test, type Locator, type Page } from "@playwright/test";

import { openEditor, openQuickFormatExtras, selectObject } from "./editor-harness";

/**
 * Paragraph formatting (issue #191).
 *
 * Selects the starter document's multi-line body frame, centers it through the Inspector and then
 * makes it a bullet list. Both assertions read the canvas: the layout engine moves every line's
 * glyph run and prefixes the bullet marker, so a passing step means the `UpdateText` command
 * reached the document and the canvas repainted from the new layout.
 *
 * The two edits are separated by the command engine's 300 ms coalescing window so each one is its
 * own undo step — a typing burst is coalesced by design, two deliberate control changes are not.
 */

/** The painted text runs of one object, in line order: `x` and the glyph string. */
async function paintedRuns(frame: Locator): Promise<{ x: number; text: string }[]> {
  return frame.locator("text").evaluateAll((nodes) =>
    nodes.map((node) => ({
      x: Number(node.getAttribute("x")),
      text: node.textContent ?? "",
    })),
  );
}

function bodyFrame(page: Page): Locator {
  return page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
}

test("centering and bullet-listing a text frame repaints the canvas", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, "body-frame");

  const frame = bodyFrame(page);
  await expect(frame).toHaveCount(1);
  await expect(page.getByTestId("inspector-paragraph")).toBeVisible();
  await expect(page.getByTestId("paragraph-align-left")).toHaveAttribute("aria-pressed", "true");

  const left = await paintedRuns(frame);
  expect(left.length).toBeGreaterThan(1);
  expect(left.some((run) => run.text.length > 0)).toBe(true);

  // Center: every line's run moves right by the half of the leftover width the layout computed.
  await page.getByTestId("paragraph-align-center").click();
  await expect(page.getByTestId("paragraph-align-center")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("paragraph-align-left")).toHaveAttribute("aria-pressed", "false");

  const centered = await paintedRuns(frame);
  expect(centered.map((run) => run.text)).toEqual(left.map((run) => run.text));
  const shifts = centered.map((run, index) => run.x - left[index]!.x);
  expect(shifts.every((shift) => shift >= 0)).toBe(true);
  expect(shifts.some((shift) => shift > 0.5)).toBe(true);

  // Two deliberate edits: give the coalescing window time to close between them.
  await page.waitForTimeout(400);

  // Bullet: every paragraph's first run is the layout engine's bullet glyph. Runs carry no
  // inter-word spaces (the `x` implies them), so the marker run is exactly the glyph.
  await page.getByTestId("paragraph-list-type").selectOption("bullet");
  const bulleted = await paintedRuns(frame);
  const markers = bulleted.filter((run) => run.text.startsWith("\u2022"));
  expect(markers.length).toBe(2); // the starter body story has two paragraphs
  expect(bulleted[0]!.text.startsWith("\u2022")).toBe(true);

  // One undo per edit, in reverse order.
  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => (await paintedRuns(frame)).some((run) => run.text.startsWith("\u2022")))
    .toBe(false);

  await page.keyboard.press("Control+z");
  const restored = await paintedRuns(frame);
  expect(restored.map((run) => run.x)).toEqual(left.map((run) => run.x));
});

/**
 * Quick-format paragraph controls (#178): the bar resolves the whole targeted scope, so a field the
 * two starter paragraphs disagree on reads `mixed` instead of the first run's value, and each new
 * numeric control writes exactly one command that moves the layout.
 */
test("quick-format reports mixed paragraph values and its numeric fields reflow the frame", async ({
  page,
}) => {
  await openEditor(page);
  await selectObject(page, "body-frame");

  const frame = bodyFrame(page);
  await expect(frame).toHaveCount(1);

  /** Every painted line of the frame: its run `x`, its baseline `y`, and the glyph text. */
  const paintedLines = async (): Promise<{ x: number; y: number; text: string }[]> =>
    frame.locator("text").evaluateAll((nodes) =>
      nodes.map((node) => ({
        x: Number(node.getAttribute("x")),
        y: Number(node.getAttribute("y")),
        text: node.textContent ?? "",
      })),
    );

  // The numeric paragraph fields moved behind the bar's `More` toggle below 1500 px of window width
  // (#608); opening it here keeps this test about the commands, not about where they are rendered.
  await openQuickFormatExtras(page);

  // The starter body: paragraph 1 has no space before, paragraph 2 has 12 pt — so the field is mixed.
  const spaceBefore = page.getByTestId("quick-format-space-before");
  await expect(spaceBefore).toBeVisible();
  await expect(spaceBefore).toHaveAttribute("data-mixed", "true");
  await expect(spaceBefore).toHaveAttribute("placeholder", "Mixed");

  /** Vertical span of the frame's painted text: the last baseline minus the first. */
  const extent = (lines: { y: number }[]) => lines[lines.length - 1]!.y - lines[0]!.y;

  const before = await paintedLines();
  expect(before.length).toBeGreaterThan(1);

  // Line height: both paragraphs are 1.35, so the field is concrete; set it to 2 and every baseline
  // gap the layout produced must grow by the same factor.
  const lineHeight = page.getByTestId("quick-format-line-height");
  await expect(lineHeight).not.toHaveAttribute("data-mixed", "true");
  await lineHeight.fill("2");
  await lineHeight.blur();
  await expect.poll(async () => (await paintedLines()).length).toBeGreaterThan(0);

  // Taller lines space the baselines further apart, so the painted block's vertical extent grows
  // even when the frame clips at the same height.
  await expect
    .poll(async () => extent(await paintedLines()), { timeout: 30_000 })
    .toBeGreaterThan(extent(before) * 1.3);

  await page.keyboard.press("Control+z");
  await expect
    .poll(async () => extent(await paintedLines()), { timeout: 30_000 })
    .toBeCloseTo(extent(before), 0);

  // First-line indent: only the paragraph's first line shifts right; the rest keep their x.
  const indent = page.getByTestId("quick-format-first-line-indent");
  await expect(indent).toBeVisible();
  const beforeIndent = await paintedLines();
  await indent.fill("24");
  await indent.blur();

  await expect
    .poll(async () => (await paintedLines())[0]!.x, { timeout: 30_000 })
    .toBeCloseTo(beforeIndent[0]!.x + 24, 0);

  await page.keyboard.press("Control+z");
  const unindented = await paintedLines();
  expect(unindented[0]!.x).toBeCloseTo(beforeIndent[0]!.x, 1);
});
