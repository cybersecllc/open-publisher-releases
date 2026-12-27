import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  collectConsoleErrors,
  FONT_READY_CEILING_MS,
  openEditor,
  openViewMenu,
  selectObject,
} from "./editor-harness.js";

/**
 * On-canvas overflow `+` click-to-link and the `Flow` chain overlay (issue #194).
 *
 * Two user-visible contracts, both painted from the same `LayoutResult` the canvas paints — the
 * badge is `FrameLayout.hasOverflow`, never a re-measure, and the arrows read `nextFrameId`:
 *
 *   1. An overflowing text frame carries a red `+` badge (`overflow-badge`); clicking it starts the
 *      link gesture (valid targets highlighted) and clicking a target dispatches the existing
 *      `LinkFrames` command. Once the story fits the target, the badge clears and the target frame
 *      paints the flowed glyphs.
 *   2. The `Flow` toolbar toggle paints connector arrows (`text-flow-connector`) between linked
 *      frames, and hides them again when switched off. Escape cancels an armed gesture.
 *
 * Everything is asserted from what a user can see: rendered objects, the badge, the Connector SVG and
 * the Inspector's own chain rows. The predicate behind the badge and the view-state rule behind the
 * toggle are pinned in `tests/unit/overflow-badge.test.ts` without a browser.
 *
 * CI verifies this: Chromium cannot launch on the agent host (missing system libs), so the spec is
 * written for the Playwright lane and not run locally.
 */
const FILLER = "Linked story text flows from frame one into frame two. ";
/** The opening words of the starter `story_body`, which frame 2 paints before it is linked. */
const BODY_STORY_OPENING = "Start typing to make this page your own";

/**
 * Glyphs a text frame paints, joined the way the DOM joins its runs: `packages/layout` carries the
 * space *between* words as an advance, so `textContent` concatenates words with no separators.
 */
function paintedGlyphs(text: string): string {
  return text.replace(/\s+/g, "");
}

/** The pixels a resize handle has to travel to trim the title frame to a single line's height. */
const TRIM_PX = 28;

test.setTimeout(120_000);

/**
 * Opens the editor and produces an overflowing `title-frame`, returning its `+` badge locator.
 *
 * The overflow is created the way a user creates it — type more text than the frame can hold, then
 * trim the frame with its south handle — so the badge is asserted against real engine output rather
 * than a doctored document.
 */
async function overflowTitleFrame(page: Page): Promise<Locator> {
  await openEditor(page);
  // Fit the whole page in the canvas: at 100% the page's right edge runs under the Inspector, so a
  // badge pinned to a frame's bottom-right corner is covered by that panel and the click never
  // reaches it. Fit-page keeps every page point inside the canvas area.
  await page.getByTestId("zoom-fit-page").click();

  // Put text into the title frame's story that cannot fit it, through the canvas editor itself.
  await selectObject(page, "title-frame");
  const pane = page.getByTestId("page").first();
  await pane.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText(FILLER.repeat(2));
  await expect(input).toContainText("Linked story text");
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);

  // Trim the frame to one line's height with a real handle drag, so the overflow is certain
  // whatever the starter title style measures. Ctrl suppresses smart-guide snapping, so the
  // committed height is the pointer delta (`autofit.spec.ts` uses the same gesture).
  await selectObject(page, "title-frame");
  const handle = await page.getByTestId("selection-handle-s").boundingBox();
  expect(handle).not.toBeNull();
  if (handle === null) throw new Error("the title frame offers no south resize handle");
  await page.keyboard.down("Control");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 - TRIM_PX, {
    steps: 8,
  });
  await page.mouse.up();
  await page.keyboard.up("Control");

  // The chain tail overflows: the layout says so, and the canvas paints the badge for it.
  const badge = page.locator('[data-testid="overflow-badge"][data-frame-id="title-frame"]');
  await expect(badge).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  return badge;
}

test("the overflow + links the overflowing frame to a second text frame", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const badge = await overflowTitleFrame(page);

  // Click the badge: the gesture highlights only the frames `LinkFrames` accepts as a target.
  await badge.click();
  await expect(page.getByTestId("link-gesture-hint")).toBeVisible();
  const target = page.locator('[data-testid="link-target"][data-frame-id="body-frame"]');
  await expect(target).toBeVisible();

  // Pick the target: one `LinkFrames` through the single DocumentStore. Click near the frame's
  // top-left corner, not its centre: the starter page's centre guide is an interactive `guide-line`
  // div that sits above the overlay at x = 306 pt and would intercept a click on the centre.
  await target.click({ position: { x: 12, y: 12 } });

  // The story now fits the second frame, so the overflow badge clears …
  await expect(badge).toHaveCount(0, { timeout: FONT_READY_CEILING_MS });
  // … and the flowed glyphs paint in frame 2 instead of its own story.
  const second = page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
  await expect
    .poll(async () => paintedGlyphs((await second.textContent()) ?? ""), {
      timeout: FONT_READY_CEILING_MS,
    })
    .toContain(paintedGlyphs(FILLER));
  await expect
    .poll(async () => paintedGlyphs((await second.textContent()) ?? ""), {
      timeout: FONT_READY_CEILING_MS,
    })
    .not.toContain(paintedGlyphs(BODY_STORY_OPENING));

  // The Inspector's own chain rows agree: one link, and the text fits the tail.
  await selectObject(page, "title-frame");
  await expect(page.getByTestId("linked-frames-position")).toHaveText("Frame 1 of 2");
  await expect(page.getByTestId("linked-frames-overflow")).toHaveText("Fits last frame", {
    timeout: FONT_READY_CEILING_MS,
  });

  expect(errors).toEqual([]);
});

test("Escape cancels the link gesture without touching the document", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const badge = await overflowTitleFrame(page);

  await badge.click();
  await expect(page.getByTestId("link-gesture-hint")).toBeVisible();
  const target = page.locator('[data-testid="link-target"][data-frame-id="body-frame"]');
  await expect(target).toBeVisible();

  // Escape cancels: the highlight goes away and the badge is still there, still overflowing.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("link-gesture-hint")).toHaveCount(0);
  await expect(target).toHaveCount(0);
  await expect(badge).toBeVisible();
  await selectObject(page, "title-frame");
  await expect(page.getByTestId("linked-frames-position")).toHaveText("Frame 1 of 1");

  expect(errors).toEqual([]);
});

test("the Flow toggle draws chain arrows between linked frames", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // A chain to draw: title frame → body frame, created from the Inspector's picker.
  await selectObject(page, "title-frame");
  await page.getByTestId("linked-frames-picker").selectOption("body-frame");
  await page.getByTestId("linked-frames-link").click();
  await expect(page.getByTestId("linked-frames-position")).toHaveText("Frame 1 of 2");

  // Off by default: a link is document state, the arrows are optional chrome.
  // The Flow toggle lives in the View popover (#582), so open it first.
  await openViewMenu(page);
  const toggle = page.getByTestId("toggle-flow");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("text-flow-chain")).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  // One connector, from the head frame to the frame it flows into, drawn as SVG geometry.
  const connector = page.locator(
    '[data-testid="text-flow-connector"][data-from-frame-id="title-frame"]',
  );
  await expect(connector).toHaveCount(1);
  await expect(connector).toHaveAttribute("data-to-frame-id", "body-frame");
  await expect(connector.locator("line")).toHaveCount(1);
  await expect(connector.locator("polygon")).toHaveCount(1);

  // Toggling off hides the arrows; the link itself is untouched.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("text-flow-chain")).toHaveCount(0);
  await expect(page.getByTestId("linked-frames-position")).toHaveText("Frame 1 of 2");

  expect(errors).toEqual([]);
});
