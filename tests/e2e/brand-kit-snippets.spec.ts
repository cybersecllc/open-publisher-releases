/**
 * Brand Kit object snippets end to end (issue #222).
 *
 * The unit suite pins capture/instantiate against a fake store; this spec pins the user path the
 * issue names: select a shape and an image, save them as a snippet, reload the editor (a fresh
 * document — the snippet has to survive on its own), insert the snippet and see both objects paint
 * on the canvas, then remove them with one undo. A second test proves deletion is durable too.
 *
 * The image arrives through the real `insert-image-input` file picker path, so the snippet's bytes
 * travel the same route a user's logo does: picked file → asset store → snippet record in
 * IndexedDB → fresh asset id on insert. The canvas assertion is `<image href="blob:…">`, which only
 * renders if the re-ided asset's bytes were registered before `AddObjects` ran.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  FONT_READY_CEILING_MS,
  STARTER_RULE,
  collectConsoleErrors,
  dismissRestorePrompt,
  objectCount,
  openEditor,
  openToolsMenu,
  pageCanvas,
  selectObject,
  shiftClickObject,
  undo,
} from "./editor-harness";

const LOGO_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">',
  '<rect width="64" height="64" fill="#1F6FEB"/></svg>',
].join("");

/** The image frame painted on the active page. */
function imageFrames(page: Page) {
  return pageCanvas(page).locator('[data-testid="image-frame"]');
}

/** Inserts the SVG logo through the toolbar's file picker and returns the new object's id. */
async function insertLogo(page: Page): Promise<string> {
  await page.getByTestId("insert-image-input").setInputFiles({
    name: "logo.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(LOGO_SVG),
  });
  await expect(imageFrames(page)).toHaveCount(1);
  await expect(imageFrames(page).first()).toHaveAttribute("href", /^blob:/);
  const objectId = await page.getByTestId("selection-box").getAttribute("data-object-id");
  if (objectId === null) throw new Error("inserting an image did not select it");
  return objectId;
}

/** Opens the Brand Kit popover and waits for the snippet list to settle. */
async function openBrandKit(page: Page) {
  await openToolsMenu(page);
  await page.getByTestId("brand-kit-open").click();
  const panel = page.getByTestId("brand-kit-panel");
  await expect(panel).toBeVisible();
  return panel;
}

/** Saves the current selection (shape + image) under `name` and waits for the confirmation. */
async function saveSelectionSnippet(page: Page, panel: Locator, name: string) {
  await page.getByTestId("snippet-name").fill(name);
  await expect(page.getByTestId("snippet-save")).toBeEnabled();
  await page.getByTestId("snippet-save").click();
  await expect(page.getByTestId("snippet-message")).toContainText(`Saved “${name}”`);
  await expect(panel.locator('[data-testid^="snippet-insert-"]')).toHaveCount(1);
}

/** Reloads to a fresh document, discarding the autosave draft the reload offers to restore. */
async function reloadEditor(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await dismissRestorePrompt(page);
  await expect(page.getByTestId("font-status")).toHaveText(/^Fonts ready: \d+ faces$/, {
    timeout: FONT_READY_CEILING_MS,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
}

test("saves a shape + image snippet, reloads, inserts a fresh copy and undoes it in one step", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  const logoId = await insertLogo(page);
  await selectObject(page, STARTER_RULE);
  await shiftClickObject(page, logoId);

  const panel = await openBrandKit(page);
  await saveSelectionSnippet(page, panel, "Acme badge");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // The snippet has no link to this document: reloading to a fresh document must keep it.
  await reloadEditor(page);
  const before = await objectCount(page);
  expect(before).toBeGreaterThanOrEqual(3);
  await expect(imageFrames(page)).toHaveCount(0);

  const reopened = await openBrandKit(page);
  await expect(reopened.getByRole("button", { name: "Insert" })).toHaveCount(1);
  await reopened.getByRole("button", { name: "Insert" }).click();

  // Both captured objects land: one more image (with live bytes) and one more shape.
  await expect.poll(() => objectCount(page)).toBe(before + 2);
  await expect(imageFrames(page)).toHaveCount(1);
  await expect(imageFrames(page).first()).toHaveAttribute("href", /^blob:/);

  // Insertion is an ordinary AddObjects: one undo removes the whole copy.
  await undo(page);
  await expect.poll(() => objectCount(page)).toBe(before);
  await expect(imageFrames(page)).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("deleting a saved snippet survives a reload", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await page.getByTestId("zoom-100").click();

  await insertLogo(page);
  const panel = await openBrandKit(page);
  await saveSelectionSnippet(page, panel, "Discarded badge");

  await panel.locator('[data-testid^="snippet-delete-"]').click();
  await expect(panel.locator('[data-testid^="snippet-insert-"]')).toHaveCount(0);
  await expect(panel).toContainText("No snippets yet.");

  await reloadEditor(page);
  const reopened = await openBrandKit(page);
  await expect(reopened.locator('[data-testid^="snippet-insert-"]')).toHaveCount(0);
  await expect(reopened).toContainText("No snippets yet.");

  expect(errors).toEqual([]);
});
