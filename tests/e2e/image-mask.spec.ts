import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor, pageCanvas, undo } from "./editor-harness.js";

/**
 * Image mask shapes through the Inspector (issue #211).
 *
 * `maskShape` has unit coverage in `packages/core/src/mask.test.ts` and the Inspector command is
 * pinned in `apps/web/src/components/AppearanceInspector.tsx`, but nothing exercised the browser
 * path the acceptance criterion names: select an image frame, pick Circle in the Inspector, and
 * see the canvas paint the clip. The assertion is the clip the canvas really draws — core's
 * `imageFrameClip` makes the circle mask produce a `<clipPath>` containing an `<ellipse>`, and the
 * painted `<image>` gets `clip-path="url(#…)`. One Ctrl+Z must restore the previous mask and
 * remove that clip again.
 *
 * The dropped 8 × 8 PNG fits `contain` in its 180 × 120 pt frame, so it does not overflow and a
 * `none` mask paints no clip at all — the clipPath is entirely the mask's doing, not the fit's.
 */

/** An 8 × 8 solid PNG, the same real image `image-drop.spec.ts` places. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";

/** Drops a real PNG over the active page, the window-level events a user's drag raises. */
async function dropPng(page: Page): Promise<void> {
  await page.evaluate((base64) => {
    const pageElement = document.querySelector<HTMLElement>(
      '[data-testid="pasteboard"] [data-page-index="0"]',
    );
    if (pageElement === null) throw new Error("the active page is not on screen");
    const rect = pageElement.getBoundingClientRect();
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([bytes], "portrait.png", { type: "image/png" }));
    for (const kind of ["dragenter", "dragover", "drop"]) {
      window.dispatchEvent(
        new DragEvent(kind, {
          dataTransfer,
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width * 0.4,
          clientY: rect.top + rect.height * 0.35,
        }),
      );
    }
  }, PNG_BASE64);
}

test("choosing the Circle mask clips the image frame on canvas, and one undo clears it", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();
  await dropPng(page);
  await expect(frames).toHaveCount(before + 1);

  // The dropped frame arrives selected, so the Inspector already shows its Appearance section.
  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(objectId).not.toBeNull();
  const clipPath = canvas.locator(`[data-testid="image-clip-${objectId}"]`);
  const frame = canvas.locator(`[data-object-id="${objectId}"] [data-testid="image-frame"]`);

  const mask = page.getByTestId("mask-shape");
  await expect(page.getByTestId("inspector-appearance")).toBeVisible();
  await expect(mask).toHaveValue("none");
  await expect(mask).toBeEnabled();

  // A `contain`-fitted 8 × 8 photo does not overflow its frame, so a `none` mask paints no clip.
  await expect(clipPath).toHaveCount(0);
  expect(await frame.getAttribute("clip-path")).toBeNull();

  await mask.selectOption("circle");
  await mask.blur();

  // The Inspector itself committed the change…
  await expect(mask).toHaveValue("circle");
  // …and the canvas paints the ellipse clip, with the image referencing it.
  await expect(clipPath).toHaveCount(1);
  await expect(clipPath.locator("ellipse")).toHaveCount(1);
  await expect(clipPath.locator("rect")).toHaveCount(0);
  await expect(frame).toHaveAttribute("clip-path", `url(#opub-clip-${objectId})`);
  // A circle derives its radius from the frame, so the radius input is a dead control and is
  // disabled rather than removed.
  await expect(page.getByTestId("corner-radius")).toBeDisabled();

  // One SetObjectStyle: Ctrl+Z puts the mask back and removes the clip.
  await undo(page);
  await expect(mask).toHaveValue("none");
  await expect(clipPath).toHaveCount(0);
  expect(await frame.getAttribute("clip-path")).toBeNull();
  await expect(page.getByTestId("corner-radius")).toBeEnabled();

  expect(errors).toEqual([]);
});
