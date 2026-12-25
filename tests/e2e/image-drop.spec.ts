import { expect, test, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor, pageCanvas } from "./helpers";
import { redo, selectionBox, undo } from "./editor-harness.js";

/**
 * Dropped image files (#200).
 *
 * `OpubIo`'s window drop handler used to treat every file as an `.opub` archive, so a PNG dragged
 * from Explorer raised the "This isn’t a readable .opub file" dialog instead of placing the photo.
 * This drops a real PNG over the active page and asserts the user-visible result: the drag overlay
 * names both kinds of file, an image frame paints on the active page inside a fresh selection, and
 * one Ctrl+Z removes it again.
 */

/** An 8 × 8 solid PNG, built with zlib so the fixture is a real image the browser can decode. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";

interface DropPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Dispatches drag events over the active page with a synthetic PNG, the same window-level events a
 * real drag produces. The point is a fraction into the page box, so the drop is over the page
 * itself (where `OpubIo` reads a placement) rather than the pasteboard around it. `at` overrides
 * it with viewport coordinates (over an existing frame, for a replacement drop).
 */
async function dropPng(
  page: Page,
  events: readonly string[],
  at?: DropPoint,
  files: readonly { base64: string; name: string }[] = [
    { base64: PNG_BASE64, name: "holiday-photo.png" },
  ],
): Promise<DropPoint> {
  return page.evaluate(
    ({ kinds, at: explicit, files: fileSpecs }) => {
      const pageElement = document.querySelector<HTMLElement>(
        '[data-testid="pasteboard"] [data-page-index="0"]',
      );
      if (pageElement === null) throw new Error("the active page is not on screen");
      const rect = pageElement.getBoundingClientRect();
      const point = explicit ?? {
        x: rect.left + rect.width * 0.4,
        y: rect.top + rect.height * 0.35,
      };

      const dataTransfer = new DataTransfer();
      for (const spec of fileSpecs) {
        const raw = atob(spec.base64);
        const bytes = new Uint8Array(raw.length);
        for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
        dataTransfer.items.add(new File([bytes], spec.name, { type: "image/png" }));
      }

      for (const kind of kinds) {
        window.dispatchEvent(
          new DragEvent(kind, {
            dataTransfer,
            bubbles: true,
            cancelable: true,
            clientX: point.x,
            clientY: point.y,
          }),
        );
      }
      return point;
    },
    { kinds: events, at: at ?? null, files },
  );
}

test("dropping a PNG places an image frame on the active page", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();

  await dropPng(page, ["dragenter", "dragover"]);
  const overlay = page.getByTestId("file-drop-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Drop an .opub document or image file");

  await dropPng(page, ["drop"]);

  // No container dialog: the image was placed, not opened as an archive.
  await expect(page.getByTestId("error-dialog")).toBeHidden();
  await expect(overlay).toBeHidden();
  await expect(frames).toHaveCount(before + 1);

  // The new frame is selected, and it is the one that paints the image.
  const selected = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(selected).not.toBeNull();
  await expect(
    canvas.locator(`[data-object-id="${selected}"] [data-testid="image-frame"]`),
  ).toHaveCount(1);

  // It is centred on the drop point (40% × 35% of the US Letter starter page), not on the page
  // centre the Insert tool uses — the 180 × 120 pt frame's top-left sits half a frame away.
  const box = await selectionBox(page);
  expect(Math.abs(box.x + box.width / 2 - 612 * 0.4)).toBeLessThanOrEqual(4);
  expect(Math.abs(box.y + box.height / 2 - 792 * 0.35)).toBeLessThanOrEqual(4);

  // One Ctrl+Z undoes the whole drop — frame and asset declaration together.
  await undo(page);
  await expect(frames).toHaveCount(before);

  expect(errors).toEqual([]);
});

/** A second, visibly different 8 × 8 PNG, so a replacement is detectable in the rendered href. */
const OTHER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAGUlEQVR4nGP8z8Dwn4EIwESMolGF1FEIAJqkAhHc8W9iAAAAAElFTkSuQmCC";

test("dropping a photo onto an existing image frame replaces it in place", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();

  // Place a frame first (#200), then aim the replacement at the frame's own centre.
  await dropPng(page, ["drop"]);
  await expect(frames).toHaveCount(before + 1);
  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(objectId).not.toBeNull();
  const group = canvas.locator(`[data-object-id="${objectId}"]`);
  // The frame's *asset id*, not the blob URL string: a blob URL is re-minted whenever the asset
  // leaves and re-enters the side-car, so undo restoring the photo legitimately hands back a fresh
  // URL for the same bytes. The asset id is the document's own identity for the photo (#273).
  const assetOf = () => group.locator('[data-testid="image-frame"]').getAttribute("data-asset-id");
  const originalAsset = await assetOf();
  const originalBox = await selectionBox(page);

  const box = await group.boundingBox();
  if (box === null) throw new Error("the placed frame has no on-screen box");
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // Hovering the frame says what the drop will do, instead of the generic page-wide banner.
  await dropPng(page, ["dragenter", "dragover"], centre);
  const highlight = page.getByTestId("image-replace-target");
  await expect(highlight).toBeVisible();
  await expect(highlight).toContainText("Drop to replace photo");

  await dropPng(page, ["drop"], centre, [{ base64: OTHER_PNG_BASE64, name: "new-photo.png" }]);

  // Same object, same geometry, new content: no second frame on top.
  await expect(frames).toHaveCount(before + 1);
  await expect(highlight).toBeHidden();
  expect(await assetOf()).not.toBe(originalAsset);
  expect(await selectionBox(page)).toEqual(originalBox);

  // One Ctrl+Z puts the previous photo back — the frame itself never left.
  await undo(page);
  await expect(frames).toHaveCount(before + 1);
  expect(await assetOf()).toBe(originalAsset);
  await redo(page);
  expect(await assetOf()).not.toBe(originalAsset);

  expect(errors).toEqual([]);
});

test("a multi-file drop replaces only the frame under the cursor", async ({ page }) => {
  await openEditor(page);
  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();

  await dropPng(page, ["drop"]);
  await expect(frames).toHaveCount(before + 1);
  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  const group = canvas.locator(`[data-object-id="${objectId}"]`);
  const box = await group.boundingBox();
  if (box === null) throw new Error("the placed frame has no on-screen box");

  await dropPng(page, ["drop"], { x: box.x + box.width / 2, y: box.y + box.height / 2 }, [
    { base64: OTHER_PNG_BASE64, name: "first.png" },
    { base64: PNG_BASE64, name: "second.png" },
  ]);

  // One replacement plus one new frame: the frame under the cursor is not duplicated and the
  // second file is not dropped on the floor.
  await expect(frames).toHaveCount(before + 2);
});

test("dropping a non-image file creates no frame", async ({ page }) => {
  await openEditor(page);
  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();

  await page.evaluate(() => {
    const pageElement = document.querySelector<HTMLElement>(
      '[data-testid="pasteboard"] [data-page-index="0"]',
    );
    if (pageElement === null) throw new Error("the active page is not on screen");
    const rect = pageElement.getBoundingClientRect();
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["just some text"], "notes.txt", { type: "text/plain" }));
    window.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width * 0.4,
        clientY: rect.top + rect.height * 0.35,
      }),
    );
  });

  await expect(frames).toHaveCount(before);
  // The .opub path still reports why it could not open the file.
  await expect(page.getByTestId("error-dialog")).toBeVisible();
});

/** Drives the native picker the Replace pill owns, like a user choosing a file. */
async function pickReplacement(page: Page, base64: string, name: string): Promise<void> {
  await page.getByTestId("image-pill-replace-input").setInputFiles({
    name,
    mimeType: "image/png",
    buffer: Buffer.from(base64, "base64"),
  });
}

test("a selected image frame shows the Replace/Crop pill, and Replace swaps the photo undoably", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();
  await dropPng(page, ["drop"]);
  await expect(frames).toHaveCount(before + 1);

  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  if (objectId === null) throw new Error("the dropped frame is not selected");
  const group = canvas.locator(`[data-object-id="${objectId}"]`);
  const frame = group.locator('[data-testid="image-frame"]');
  const originalAsset = await frame.getAttribute("data-asset-id");
  if (originalAsset === null) throw new Error("the placed frame has no asset id");

  // Selecting the frame is enough: the pill is anchored to it, not hidden in the sidebar.
  const pill = page.getByTestId("image-quick-pill");
  await expect(pill).toBeVisible();
  await expect(pill).toHaveAttribute("data-object-id", objectId);

  // Crop toggles the existing on-canvas crop mode and turns into Done while it is active.
  await page.getByTestId("image-pill-crop").click();
  await expect(pill).toHaveAttribute("data-cropping", "true");
  await expect(pill.getByTestId("image-pill-crop")).toHaveText("Done");
  await expect(page.getByTestId("canvas-mode-banner")).toBeVisible();
  await page.getByTestId("image-pill-crop").click();
  await expect(pill).toHaveAttribute("data-cropping", "false");

  // Replace uses the same native picker path as the Inspector/context menu: one undoable command.
  await pickReplacement(page, OTHER_PNG_BASE64, "swap.png");
  await expect(frame).not.toHaveAttribute("data-asset-id", originalAsset);
  // Same object, no second frame: geometry and z-order are untouched by the replacement.
  await expect(frames).toHaveCount(before + 1);

  await undo(page);
  await expect(frame).toHaveAttribute("data-asset-id", originalAsset);
  await expect(frames).toHaveCount(before + 1);

  expect(errors).toEqual([]);
});

test("dropping a photo onto a locked image frame refuses instead of creating a second frame", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  const canvas = pageCanvas(page, 0);
  const frames = canvas.locator('[data-testid="image-frame"]');
  const before = await frames.count();
  await dropPng(page, ["drop"]);
  await expect(frames).toHaveCount(before + 1);

  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  expect(objectId).not.toBeNull();
  const group = canvas.locator(`[data-object-id="${objectId}"]`);
  const assetOf = () => group.locator('[data-testid="image-frame"]').getAttribute("data-asset-id");
  const originalAsset = await assetOf();
  const box = await group.boundingBox();
  if (box === null) throw new Error("the placed frame has no on-screen box");
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // Locking an image frame is an ordinary canvas action; the pill disappears with it.
  await page.mouse.click(centre.x, centre.y, { button: "right" });
  await page.getByTestId("context-menu-lock").click();
  await expect(page.getByTestId("selection-box")).toHaveAttribute("data-locked", "true");
  await expect(page.getByTestId("image-quick-pill")).toBeHidden();

  // The drag-over highlight names the refusal instead of promising a replacement.
  await dropPng(page, ["dragenter", "dragover"], centre);
  const highlight = page.getByTestId("image-replace-target");
  await expect(highlight).toBeVisible();
  await expect(highlight).toHaveAttribute("data-kind", "locked");
  await expect(highlight).toContainText("Frame is locked");

  await dropPng(page, ["drop"], centre, [{ base64: OTHER_PNG_BASE64, name: "new-photo.png" }]);

  // Refused with the object-locked error: no frame created, no asset swapped.
  await expect(page.getByTestId("error-dialog")).toBeVisible();
  await expect(page.getByTestId("error-dialog")).toContainText("locked");
  await expect(frames).toHaveCount(before + 1);
  expect(await assetOf()).toBe(originalAsset);

  expect(errors).toEqual([]);
});
