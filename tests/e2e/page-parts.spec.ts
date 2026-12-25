/**
 * Insert → Page Parts… end to end (issue #263).
 *
 * The unit suite pins the builder, the gallery catalogue and the one-command undo; this spec pins
 * the user path: open the gallery from the Insert menu, pick Pull Quote, insert it, and see the
 * part painted on the real canvas — the accent plate, the accent bar, the quotation and its
 * attribution, all under one group's id prefix — then one undo taking all of it away.
 *
 * CI runs this file with the rest of `tests/e2e` (`pnpm test:e2e`, Playwright's chromium project).
 */
import { expect, test } from "@playwright/test";

import { collectConsoleErrors, openEditor, pageCanvas, undo } from "./editor-harness";

/** `newObjectId("pagepart_pull-quote")` keeps the part id in the prefix, so the group is scoped. */
const PART_PREFIX = "pagepart_pull-quote_";

/** The canvas stamps `data-testid="object-<id>"` on every painted primitive (see PageCanvas). */
const PART_OBJECTS = `[data-testid^="object-${PART_PREFIX}"]`;

test("inserts a Pull Quote from Insert -> Page Parts and paints it on the canvas", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page);
  await expect(canvas.locator(PART_OBJECTS)).toHaveCount(0);

  await page.getByTestId("insert-menu").click();
  await page.getByTestId("insert-page-parts").click();

  const dialog = page.getByTestId("page-parts-dialog");
  await expect(dialog).toBeVisible();
  // Every card previews real built geometry, not a placeholder.
  await expect(page.getByTestId("page-part-preview")).toHaveCount(8);

  await page.getByTestId("page-part-card-pull-quote").click();
  await expect(page.getByTestId("page-part-card-pull-quote")).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await page.getByTestId("page-part-insert").click();
  await expect(dialog).toBeHidden();

  // Pull Quote: quote plate, accent bar, the italic quotation and the attribution — four objects,
  // all sharing the one group's prefix.
  const painted = canvas.locator(PART_OBJECTS);
  await expect(painted).toHaveCount(4);
  // The engine splits a sentence across line runs, so text is read as the union of what the group
  // painted and matched on single words: a wrapped phrase would never be one `<text>` element, and
  // asserting a whole sentence here was a decoder of the line breaker rather than of the insert.
  const paintedText = await painted.evaluateAll((nodes) =>
    nodes.map((node) => node.textContent ?? "").join(" "),
  );
  expect(paintedText).toContain("transparent");
  expect(paintedText).toContain("Sparano");

  // The insert is one group, so one undo removes every frame it carried.
  await undo(page);
  await expect(painted).toHaveCount(0);

  expect(errors).toEqual([]);
});
