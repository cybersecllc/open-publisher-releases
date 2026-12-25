import { readFile } from "node:fs/promises";

import { expect, test, type Download, type Page } from "@playwright/test";

import {
  deserializeOpubTemplate,
  parseDocument,
  serializeOpub,
} from "../../packages/core/src/index.js";
import { collectConsoleErrors, FONT_READY_CEILING_MS, openEditor, pageCanvas } from "./helpers";

/**
 * Portable `.opub-template` files (issue #198, `docs/SPEC.md` §3.4).
 *
 * The unit suite pins `exportTemplateFile` / `importTemplateFile` around a fixed clock. This spec
 * pins the path a person actually walks: File → Save as template, Export on the saved card, Import
 * the file the browser handed them, and start a document from that imported card. A photo is
 * placed first so "assets intact" is observable on the canvas rather than inferred from storage:
 * the created document must paint the same image asset the exported file carried.
 *
 * The last test is the refusal: a file that is not a `.opub-template` at all, and a real `.opub`
 * document, both land in the picker's inline error strip with the working list untouched. Neither
 * is an exception the user has to read a console for.
 */

/** An 8 × 8 solid PNG, the same real image `image-drop.spec.ts` places. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";

/** The name the saved template, its file and the created document all carry. */
const TEMPLATE_NAME = "House Style";

/** Saved templates are the rows under the Custom group (`data-template-source="custom"`). */
function customCards(page: Page) {
  return page.locator('[data-testid="template-row"][data-template-source="custom"]');
}

/** A one-page `.opub` document, built with the real writer so it is a valid container. */
function opubDocument(title: string): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_field_notes",
    title,
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page_1", objects: [] }],
    assets: {},
  });
  return Buffer.from(serializeOpub({ document, assets: {} }));
}

/**
 * Drops a PNG over the active page — the window-level events a real drag raises, at the placement
 * point `OpubIo` reads. One undoable command, exactly like the image-drop spec.
 */
async function dropPhoto(page: Page): Promise<void> {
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
    dataTransfer.items.add(new File([bytes], "holiday-photo.png", { type: "image/png" }));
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

/** File → Save as template…, named and submitted through the dialog a user fills in. */
async function saveAsTemplate(page: Page, name: string): Promise<void> {
  await page.getByTestId("file-menu").click();
  await page.getByTestId("file-save-template").click();
  const dialog = page.getByTestId("save-template-dialog");
  await expect(dialog).toBeVisible();
  await page.getByTestId("save-template-name").fill(name);
  await page.getByTestId("save-template-submit").click();
  await expect(dialog).toBeHidden();
}

/** Opens the picker and waits past the font-gated card grid. */
async function openPicker(page: Page): Promise<void> {
  await page.getByTestId("template-open").click();
  await expect(page.getByTestId("template-picker")).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
  await expect(page.getByTestId("template-picker-waiting")).toBeHidden({
    timeout: FONT_READY_CEILING_MS,
  });
}

/** Clicks Export on the first custom card and returns the browser's download. */
async function exportFirstCustomCard(page: Page): Promise<Download> {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("template-export").first().click(),
  ]);
  return download;
}

/** Reads a testid's text now, waiting for it to be attached. */
async function textOf(page: Page, testId: string): Promise<string> {
  const locator = page.getByTestId(testId);
  await expect(locator).toBeVisible();
  return (await locator.textContent()) ?? "";
}

/** Imports `bytes` through the picker's hidden native input, like the file dialog does. */
async function importFile(page: Page, name: string, bytes: Buffer): Promise<void> {
  await page.getByTestId("template-import-input").setInputFiles({
    name,
    mimeType: "application/zip",
    buffer: bytes,
  });
}

/** Clicks every visible toast's dismiss button, so the pill cannot cover a control. */
async function dismissToasts(page: Page): Promise<void> {
  const dismiss = page.getByTestId("toast-dismiss");
  while ((await dismiss.count()) > 0) await dismiss.first().click();
}

test("a saved template exports to an .opub-template and re-imports with its image", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);

  // A real photo is what "assets intact" is about: the template has to carry the bytes, not just
  // the document's reference to them.
  await dropPhoto(page);
  const photo = pageCanvas(page, 0).locator('[data-testid="image-frame"]');
  await expect(photo).toHaveCount(1);
  const assetId = await photo.getAttribute("data-asset-id");
  expect(assetId).not.toBeNull();

  // File → Save as template creates the custom template from the open document.
  await saveAsTemplate(page, TEMPLATE_NAME);

  await openPicker(page);
  const cards = customCards(page);
  await expect(cards).toHaveCount(1);
  await expect(cards.first().getByTestId("template-row-title")).toHaveText(TEMPLATE_NAME);
  await expect(page.locator('[data-testid="template-export"]')).toHaveCount(1);

  // Export downloads a file named for the template; the bytes are the real container, and the
  // template carries exactly the one image the document declares.
  const download = await exportFirstCustomCard(page);
  expect(download.suggestedFilename()).toBe(`${TEMPLATE_NAME}.opub-template`);
  const path = await download.path();
  expect(path, "the export should have been saved to a temp path").not.toBeNull();
  const bytes = new Uint8Array(await readFile(path as string));

  const exported = deserializeOpubTemplate(bytes);
  expect(exported.manifest.name).toBe(TEMPLATE_NAME);
  expect(Object.keys(exported.payload.assets)).toHaveLength(1);
  expect(Object.keys(exported.assets)).toHaveLength(1);
  expect(exported.assets[assetId as string]).toBeInstanceOf(Uint8Array);
  expect(exported.assets[assetId as string]?.byteLength ?? 0).toBeGreaterThan(0);
  expect(await textOf(page, "toast-message")).toBe(`Exported ${TEMPLATE_NAME}.opub-template`);

  // Import the file the user was just handed: a new custom card appears beside the original.
  await dismissToasts(page);
  await importFile(page, download.suggestedFilename(), Buffer.from(bytes));
  await expect(cards).toHaveCount(2);
  await expect(page.getByTestId("template-transfer-error")).toBeHidden();
  expect(await textOf(page, "toast-message")).toBe(`Imported “${TEMPLATE_NAME}”`);

  // The import selected its card; Create starts a document from it. The dropped photo left the
  // document unsaved, so the guard asks first — Discard is the answer that proceeds.
  await dismissToasts(page);
  await page.getByTestId("template-create").click();
  await expect(page.getByTestId("unsaved-dialog")).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
  await expect(page.getByTestId("unsaved-dialog-message")).toContainText(
    `the “${TEMPLATE_NAME}” template`,
  );
  await page.getByTestId("unsaved-discard").click();

  // The created document is the imported design, with the photo painted from the imported bytes.
  await expect(page.getByTestId("template-picker")).toBeHidden();
  await expect(page.getByTestId("document-title")).toHaveText(TEMPLATE_NAME);
  const importedPhoto = pageCanvas(page, 0).locator('[data-testid="image-frame"]');
  await expect(importedPhoto).toHaveCount(1, { timeout: FONT_READY_CEILING_MS });
  await expect(importedPhoto).toHaveAttribute("data-asset-id", assetId as string);
  expect(await importedPhoto.getAttribute("href")).toMatch(/^blob:/);

  expect(errors).toEqual([]);
});

test("a corrupt file is refused inline and leaves the template list untouched", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await openPicker(page);

  const cards = customCards(page);
  await expect(cards).toHaveCount(0);

  await importFile(page, "broken.opub-template", Buffer.from("this is not a template at all"));

  const errorStrip = page.getByTestId("template-transfer-error");
  await expect(errorStrip).toBeVisible();
  await expect(page.getByTestId("template-transfer-error-message")).toContainText(
    "“broken.opub-template”",
  );

  // The picker stays open and usable, and nothing was stored.
  await expect(page.getByTestId("template-picker")).toBeVisible();
  await expect(cards).toHaveCount(0);
  await expect(page.getByTestId("template-custom-empty")).toBeVisible();

  expect(errors).toEqual([]);
});

test("an .opub document is refused as not a template", async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openEditor(page);
  await openPicker(page);

  await importFile(page, "field-notes.opub-template", opubDocument("Field Notes"));

  const errorStrip = page.getByTestId("template-transfer-error");
  await expect(errorStrip).toBeVisible();
  await expect(errorStrip).toContainText("This isn’t a template");
  await expect(page.getByTestId("template-transfer-error-message")).toContainText(
    "“field-notes.opub-template” is a document, not an .opub-template.",
  );

  await expect(customCards(page)).toHaveCount(0);
  await expect(page.getByTestId("template-picker")).toBeVisible();

  expect(errors).toEqual([]);
});
