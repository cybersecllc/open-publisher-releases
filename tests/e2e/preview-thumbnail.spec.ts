import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";
import { unzipSync } from "fflate";

import { deserializeOpub } from "../../packages/core/src/index.js";
import { openEditor } from "./helpers";

/**
 * Issue #609: the editor's own preview scheduler now resolves faces, so a normal text document
 * saved from the app carries `preview.png` — the thumbnail the template picker and My-Templates
 * cards read.
 *
 * This is the browser half of the proof: the real `createDocumentFontLoader` fetches `/fonts`,
 * the real browser rasteriser paints page 1, and the archive that lands in the download is
 * reopened with `@opub/core`. Nothing is injected into the page.
 */

/** File → Save, then the bytes the browser actually downloaded. */
async function saveArchive(page: Page): Promise<Uint8Array> {
  await page.getByTestId("file-menu").click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("file-save").click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path, "the save should have written a file").not.toBeNull();
  return new Uint8Array(await readFile(path as string));
}

test("a saved .opub carries a root preview.png (#609)", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });

  await openEditor(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  // The thumbnail is produced off the save path: 1.5 s after the last edit, then the PDF render
  // and the raster. Instead of sleeping, save until the archive contains it — the condition is the
  // assertion, so a slow runner costs more saves, never a flake.
  await expect
    .poll(
      async () => {
        const entries = Object.keys(unzipSync(await saveArchive(page)));
        return entries.includes("preview.png");
      },
      { timeout: 45_000, intervals: [1_000, 2_000, 2_000] },
    )
    .toBe(true);

  const bytes = await saveArchive(page);
  const entries = Object.keys(unzipSync(bytes));
  // At the archive root, where `docs/DOCUMENT_SCHEMA.md` §1 names it — not under `assets/`.
  expect(entries).toContain("preview.png");
  expect(entries.some((name) => name.startsWith("assets/preview"))).toBe(false);

  const opened = deserializeOpub(bytes);
  expect(opened.preview).toBeDefined();
  expect(opened.document.assets["preview"]?.mimeType).toBe("image/png");
  expect(opened.document.assets["preview"]?.role).toBe("preview");
  // US Letter at the module's 72 dpi: one point is one pixel, read from the PNG's own IHDR.
  const preview = opened.preview as Uint8Array;
  expect([...preview.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from(preview.subarray(12, 29));
  expect(ihdr.subarray(0, 4).toString("latin1")).toBe("IHDR");
  expect(ihdr.readUInt32BE(4)).toBe(612);
  expect(ihdr.readUInt32BE(8)).toBe(792);

  // The failure this issue is about: one console warning per session, every save without a preview.
  expect(warnings.filter((line) => line.includes("preview.png"))).toEqual([]);
});
