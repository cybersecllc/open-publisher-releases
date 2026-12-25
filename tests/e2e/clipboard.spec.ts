import { expect, test, type Page } from "@playwright/test";

import {
  STARTER_RULE,
  collectConsoleErrors,
  objectCount,
  objectFrame,
  openEditor,
  selectObject,
  selectionBox,
  undo,
} from "./editor-harness.js";

/**
 * Clipboard behaviour (issue #30 / gate #33): copy, paste with the 12 pt offset, cut, duplicate and
 * pasting across pages.
 *
 * Clipboard permissions are granted so the test exercises the real `navigator.clipboard` path rather
 * than only the in-tab fallback. Every paste is asserted as *one* `AddObjects` command: one Ctrl+Z
 * must remove the whole pasted set. Assertions are about rendered objects and their committed
 * geometry, never the serialized store.
 */

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const PASTE_OFFSET_PT = 12;

interface ClipboardDocument {
  format: string;
  version: number;
  objects: { id: string; x: number; y: number; width: number; height: number }[];
}

async function clipboardText(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

async function waitForClipboard(page: Page, expectedId: string): Promise<ClipboardDocument> {
  let payload: ClipboardDocument | null = null;
  await expect
    .poll(
      async () => {
        try {
          const text = await clipboardText(page);
          if (text.length === 0) return 0;
          const parsed = JSON.parse(text) as ClipboardDocument;
          if (!parsed.objects.some((object) => object.id === expectedId)) return 0;
          payload = parsed;
          return payload.objects.length;
        } catch {
          return 0;
        }
      },
      { timeout: 5_000 },
    )
    .toBeGreaterThan(0);
  if (payload === null) throw new Error("clipboard never held the expected payload");
  return payload;
}

/** Waits until paste has selected an object other than the copied one, then returns its id. */
async function pastedObjectId(page: Page): Promise<string> {
  const box = page.getByTestId("selection-box");
  await expect.poll(async () => box.getAttribute("data-object-id")).not.toBe(STARTER_RULE);
  const id = await box.getAttribute("data-object-id");
  if (id === null) throw new Error("paste did not select an object");
  return id;
}

test("copy writes an .opub clipboard payload and paste offsets one new object", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);

  const original = await selectionBox(page);
  const before = await objectCount(page);
  expect(await objectFrame(page, STARTER_RULE).count()).toBe(1);

  await page.keyboard.press("Control+c");
  const payload = await waitForClipboard(page, STARTER_RULE);
  expect(payload.format).toBe("opub-clipboard");
  expect(payload.version).toBe(1);
  expect(payload.objects).toHaveLength(1);
  expect(payload.objects[0]?.id).toBe(STARTER_RULE);

  await page.keyboard.press("Control+v");
  await expect.poll(() => objectCount(page)).toBe(before + 1);

  const pastedId = await pastedObjectId(page);
  expect(pastedId).not.toBe(STARTER_RULE);
  expect(await objectFrame(page, pastedId).count()).toBe(1);
  expect(await objectFrame(page, STARTER_RULE).count()).toBe(1);

  // A paste is shifted by PASTE_OFFSET_PT on both axes, and nothing else changes.
  const pasted = await selectionBox(page);
  expect(pasted.x).toBeCloseTo(original.x + PASTE_OFFSET_PT, 3);
  expect(pasted.y).toBeCloseTo(original.y + PASTE_OFFSET_PT, 3);
  expect(pasted.width).toBeCloseTo(original.width, 3);
  expect(pasted.height).toBeCloseTo(original.height, 3);

  // One paste = one command = one undo.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(objectFrame(page, pastedId)).toHaveCount(0);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("cut copies and deletes in one command; one undo restores the object", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();
  await selectObject(page, STARTER_RULE);
  const before = await objectCount(page);

  await page.keyboard.press("Control+x");
  await expect.poll(() => objectCount(page)).toBe(before - 1);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(0);

  const payload = await waitForClipboard(page, STARTER_RULE);
  expect(payload.objects.map((object) => object.id)).toEqual([STARTER_RULE]);

  // Cut is copy-then-delete: a single DeleteObjects command, so one undo brings it back whole.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(objectFrame(page, STARTER_RULE)).toHaveCount(1);

  expect(errors).toEqual([]);
});

test("paste across pages lands once on the target page and undoes in one step", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page, "?pages=2");
  await page.getByTestId("zoom-100").click();
  await expect(page.getByTestId("page")).toHaveCount(2);

  const page1Before = await objectCount(page, 0);
  const page2Before = await objectCount(page, 1);

  await selectObject(page, STARTER_RULE, 0);
  await page.keyboard.press("Control+c");
  await waitForClipboard(page, STARTER_RULE);

  await page.getByTestId("page-thumb").nth(1).click();
  await expect(page.getByTestId("inspector-page-index")).toHaveText("2 of 2");
  await expect(page.getByTestId("page").nth(1)).toHaveAttribute("data-active", "true");

  await page.keyboard.press("Control+v");
  await expect.poll(() => objectCount(page, 1)).toBe(page2Before + 1);
  const pastedId = await pastedObjectId(page);

  // Exactly one rendered copy, on page 2 only; page 1 is untouched.
  expect(await objectFrame(page, pastedId, 1).count()).toBe(1);
  expect(await objectFrame(page, pastedId, 0).count()).toBe(0);
  expect(await objectCount(page, 0)).toBe(page1Before);
  expect(await objectFrame(page, STARTER_RULE, 0).count()).toBe(1);

  // One undo removes the pasted object from the target page and nothing else.
  await undo(page);
  await expect.poll(() => objectCount(page, 1)).toBe(page2Before);
  await expect(objectFrame(page, pastedId, 1)).toHaveCount(0);
  expect(await objectCount(page, 0)).toBe(page1Before);

  expect(errors).toEqual([]);
});
