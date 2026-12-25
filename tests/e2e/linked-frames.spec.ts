import { expect, test, type Page } from "@playwright/test";

import { clickObject, doubleClickObject, openEditor } from "./open-editor.js";

/**
 * Linked frames (issue #29): the Inspector can create and break a `nextFrameId` chain, and the
 * layout engine flows the story through it.
 *
 * The starter document gives two page-owned text frames on page 1 (`title-frame` carrying
 * `story_title`, `body-frame` carrying `story_body`). Linking title → body makes the head frame's
 * story the chain's story — the layout engine lays out `story_title` into both frames and only the
 * last frame may report `hasOverflow` — so enough text typed into the title frame must spill into
 * the body frame. Breaking the link puts the body frame back on its own story and moves the
 * overflow back to frame 1.
 *
 * CI verifies this (Chromium cannot launch on the agent host). `tests/unit/linked-frames.test.ts`
 * covers the chain helpers and the command wiring without a browser.
 */
const FILLER = "Linked story text flows from frame one into frame two. ";
const PASTED = FILLER.repeat(40);
/** The opening of the starter `story_body` text painted by `body-frame`. */
// The starter document's opening words (#185 replaced the developer copy with onboarding text).
// `paintedGlyphs` collapses whitespace, so the assertion compares words, not spacing.
const BODY_STORY_OPENING = "Start typing to make this page your own";

/**
 * The glyphs a text frame paints, joined the way the DOM joins its runs.
 *
 * `packages/layout` emits one `LayoutRun` per shaped piece and carries the gap *between* words as
 * `gapBeforePt` on the run — a space is an advance, never a glyph. `PageCanvas` paints one `<text>`
 * per run, so `textContent` concatenates a paragraph's words with no separators:
 * `"Everyglyphonthispage…"`. Comparing on the glyphs alone asserts what the frame actually paints
 * without reintroducing spaces the layout engine deliberately does not write.
 */
function paintedGlyphs(text: string): string {
  return text.replace(/\s+/g, "");
}

async function collectConsoleErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}

// Every readiness wait here keeps the suite's 30 s font/canvas ceiling, and the run types 2 200
// characters through the layout engine. The per-test budget must clear those ceilings, or a slow
// wait is reported as "Test timeout of 30000ms exceeded" instead of the assertion that failed.
test.setTimeout(120_000);

test("link two frames, flow text into the second, then break the link", async ({ page }) => {
  const errors = await collectConsoleErrors(page);
  await openEditor(page);

  const bodyFrame = page.locator('[data-testid="page-canvas"] g[data-object-id="body-frame"]');
  // Before linking, the body frame paints its own story. Painting is font-gated like every other
  // canvas assertion in the suite, so the readiness wait keeps the 30 s ceiling.
  await expect
    .poll(async () => paintedGlyphs((await bodyFrame.textContent()) ?? ""), { timeout: 30_000 })
    .toContain(paintedGlyphs(BODY_STORY_OPENING));

  // Selection drives the Inspector: the link reads "selected frame → chosen frame".
  await clickObject(page, "title-frame");
  const position = page.getByTestId("linked-frames-position");
  await expect(position).toHaveText("Frame 1 of 1", { timeout: 30_000 });
  await expect(page.getByTestId("linked-frames-next")).toHaveText("—");

  // Create the chain: title-frame is the tail, body-frame is a free chain head.
  await page.getByTestId("linked-frames-picker").selectOption("body-frame");
  await page.getByTestId("linked-frames-link").click();
  await expect(position).toHaveText("Frame 1 of 2");
  await expect(page.getByTestId("linked-frames-next")).toHaveText("body-frame");
  // The short title story fits the chain end to end.
  await expect(page.getByTestId("linked-frames-overflow")).toHaveText("Fits last frame");

  // Type enough text into the head frame that it cannot possibly fit one 48 pt frame.
  await doubleClickObject(page, "title-frame");
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText(PASTED);
  await expect(input).toHaveValue(/Linked story text flows/);
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);

  // Ending the edit leaves nothing selected: `beginTextEdit` in the document store drops the
  // selection when editing starts (the caret owns the frame while typing), and `endTextEdit` does
  // not restore it. The Inspector therefore shows document properties until a frame is selected
  // again, so re-select the title frame before reading its linked-frames rows.
  await clickObject(page, "title-frame");
  await expect(position).toHaveText("Frame 1 of 2");

  // The overflow belongs to the last frame: the story now overflows frame 2, not frame 1 …
  await expect(page.getByTestId("linked-frames-overflow")).toHaveText("Overflows last frame", {
    timeout: 30_000,
  });
  // … and the body frame paints the flowed story instead of its own.
  await expect
    .poll(async () => paintedGlyphs((await bodyFrame.textContent()) ?? ""), { timeout: 30_000 })
    .not.toContain(paintedGlyphs(BODY_STORY_OPENING));
  expect(paintedGlyphs((await bodyFrame.textContent()) ?? "")).not.toBe("");

  // Break the link: the overflow returns to frame 1 and frame 2 gets its own story back.
  // No re-click here: the frame selected at line 90 is still selected, and a second press on the
  // same point inside `PageCanvas`'s 400 ms / 6 pt window is the app's *double-click* gesture —
  // it opens the text editor, which drops the selection and swaps the Inspector back to document
  // properties (the `linked-frames-*` rows disappear).
  await expect(position).toHaveText("Frame 1 of 2");
  await page.getByTestId("linked-frames-unlink").click();
  await expect(position).toHaveText("Frame 1 of 1");
  await expect(page.getByTestId("linked-frames-next")).toHaveText("—");
  await expect(page.getByTestId("linked-frames-overflow")).toHaveText("Overflows last frame", {
    timeout: 30_000,
  });
  await expect
    .poll(async () => paintedGlyphs((await bodyFrame.textContent()) ?? ""), { timeout: 30_000 })
    .toContain(paintedGlyphs(BODY_STORY_OPENING));

  expect(errors).toEqual([]);
});
