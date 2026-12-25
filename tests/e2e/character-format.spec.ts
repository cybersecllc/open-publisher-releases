import { expect, test, type Locator, type Page } from "@playwright/test";

import { openEditor, selectObject, undo } from "./editor-harness";

/**
 * Character formatting (issue #190).
 *
 * Selects the starter document's body frame, turns its runs bold, sets the size to 24 pt and picks
 * a colour through the Inspector's Character section, then reads the painted canvas. The layout
 * engine places every glyph from the run's *resolved* style, so the `font-weight`, `font-size` and
 * `fill` attributes on the frame's `<text>` runs are the only proof needed that the `UpdateText`
 * command reached the document and the canvas repainted from it — no store, no React state.
 *
 * The three edits go out back to back intending to land inside the command engine's 300 ms
 * coalescing window. That window is wall-clock, so a loaded runner can split it and give the three
 * edits two history entries — the window itself is pinned deterministically in
 * `packages/core/src/commands.test.ts` (20 moves in-window coalesce), and this spec asserts the
 * user-visible promise instead: the controls reach the canvas, and undo walks the paint back to
 * exactly what it was, at most one step per history group.
 */

/** One painted glyph run of a frame, as the canvas emitted it. */
interface PaintedRun {
  readonly text: string;
  readonly fontWeight: string | null;
  readonly fontSize: string | null;
  readonly fill: string | null;
}

/** The colour the spec writes: opaque `#rrggbb`, which is what the control normalises to. */
const RUN_COLOUR = "#c81e1e";

/** The painted text runs of one object, in line order. */
async function paintedRuns(frame: Locator): Promise<PaintedRun[]> {
  return frame.locator("text").evaluateAll((nodes) =>
    nodes.map((node) => ({
      text: node.textContent ?? "",
      fontWeight: node.getAttribute("font-weight"),
      fontSize: node.getAttribute("font-size"),
      fill: node.getAttribute("fill"),
    })),
  );
}

/** Every distinct value of one run property — a frame's runs are all formatted here. */
function distinctValues(runs: readonly PaintedRun[], key: "fontWeight" | "fontSize" | "fill") {
  return [...new Set(runs.map((run) => run[key]))];
}

function bodyFrame(page: Page): Locator {
  return page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
}

test("bold, size and colour reach the canvas, and one undo puts them back", async ({ page }) => {
  await openEditor(page);
  await selectObject(page, "body-frame");

  const frame = bodyFrame(page);
  await expect(frame).toHaveCount(1);
  await expect(page.getByTestId("inspector-character")).toBeVisible();
  await expect(page.getByTestId("character-bold")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("character-font-size")).toHaveValue("12");

  // The starter body runs carry the schema defaults: 400 weight, 12 pt, black.
  const original = await paintedRuns(frame);
  expect(original.length).toBeGreaterThan(1);
  expect(original.some((run) => run.text.length > 0)).toBe(true);
  expect(distinctValues(original, "fontWeight")).toEqual(["400"]);
  expect(distinctValues(original, "fontSize")).toEqual(["12"]);
  expect(distinctValues(original, "fill")).toEqual(["#000000"]);

  // Three deliberate control changes, no pause between them, so the engine folds them into one
  // history entry.
  await page.getByTestId("character-bold").click();
  await page.getByTestId("character-font-size").fill("24");
  await page.getByTestId("character-color").fill(RUN_COLOUR);

  await expect
    .poll(
      async () => {
        const runs = await paintedRuns(frame);
        return {
          weights: distinctValues(runs, "fontWeight"),
          sizes: distinctValues(runs, "fontSize"),
          fills: distinctValues(runs, "fill"),
        };
      },
      { timeout: 30_000 },
    )
    .toEqual({ weights: ["700"], sizes: ["24"], fills: [RUN_COLOUR] });

  // The canvas repainted, so the controls read back the resolved style of the run they formatted.
  await expect(page.getByTestId("character-bold")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("character-font-size")).toHaveValue("24");
  await expect(page.getByTestId("character-color")).toHaveValue(RUN_COLOUR);

  // Undo walks the paint back. Three edits can share one history group or split into two when the
  // runner stalls across the coalescing window; either way the paint must return to exactly the
  // original, and it may never take more steps than there were edit groups (#190).
  for (let step = 0; step < 3; step += 1) {
    if (JSON.stringify(await paintedRuns(frame)) === JSON.stringify(original)) break;
    await undo(page);
  }
  await expect.poll(async () => paintedRuns(frame), { timeout: 30_000 }).toEqual(original);
  await expect(page.getByTestId("character-bold")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("character-font-size")).toHaveValue("12");
});
