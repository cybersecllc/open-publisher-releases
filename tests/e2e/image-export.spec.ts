import { readFile } from "node:fs/promises";

import { expect, test, type Download, type Page } from "@playwright/test";

import { collectConsoleErrors, openEditor, openExportDialog } from "./helpers";

/**
 * PNG and JPEG export, painted by pdf.js in a real browser (M6 gate row 8).
 *
 * The dialog has offered PDF | PNG | JPEG at 72/150/300 dpi since #166, and `rasterisePdfInBrowser`
 * is unit-tested for its argument validation — but that test runs in Node, where pdf.js has no
 * canvas to paint into. Nothing downloaded an image and looked at it, so "the pdf.js canvas encode
 * works" was an assumption. These specs close that gap: they drive the real dialog, let Chromium
 * save the file the `<a download>` link produces, and read the bytes back off disk.
 *
 * The assertions are about the file, parsed by hand — no image library is in the root
 * devDependencies, so the PNG signature and the IHDR width/height are read out of the first 24
 * bytes and the JPEG's SOI/EOI markers out of its first and last three. The expected pixel size is
 * `round(pagePt × 150 / 72)`, with the page size taken from the Inspector (what a user reads), so
 * the check is independent of the dialog's own preview line rather than a restatement of it.
 */

test.use({ acceptDownloads: true });

const DPI = 150;

/** The 8-byte PNG signature: `89 50 4E 47 0D 0A 1A 0A`. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** The JPEG start-of-image marker. */
const JPEG_SOI = [0xff, 0xd8, 0xff] as const;

/** The JPEG end-of-image marker. */
const JPEG_EOI = [0xff, 0xd9] as const;

/** The bytes Chromium actually saved for a download. */
async function savedBytes(download: Download): Promise<Uint8Array> {
  const path = await download.path();
  expect(path, "the download should have been saved to a temp path").not.toBeNull();
  return new Uint8Array(await readFile(path as string));
}

/**
 * Width and height read straight out of the PNG's IHDR chunk.
 *
 * Layout: 8-byte signature, 4-byte chunk length, 4-byte chunk type, then width and height as
 * big-endian 32-bit integers at offsets 16 and 20. Reading them here rather than decoding the
 * image means the assertion is about the encoder's own header, not a library's normalisation.
 */
function pngIhdr(bytes: Uint8Array): { width: number; height: number } {
  expect(bytes.length, "an exported PNG is more than a signature").toBeGreaterThan(24);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([...PNG_SIGNATURE]);
  expect(String.fromCharCode(...bytes.subarray(12, 16)), "first chunk is IHDR").toBe("IHDR");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * The active page size in points, as the Inspector states it.
 *
 * The starter fixture is US Letter in inches ("8.50 × 11.00 in"); the unit is read from the same
 * line so a document set to millimetres still converts to the points the rasteriser multiplies.
 */
async function pageSizePt(page: Page): Promise<{ widthPt: number; heightPt: number }> {
  const text = (await page.getByTestId("inspector-page-size").textContent()) ?? "";
  const match = /([\d.]+)\s*×\s*([\d.]+)\s*(in|mm)/.exec(text);
  expect(match, `the Inspector should state the page size, read "${text}"`).not.toBeNull();
  const [, width, height, unit] = match as RegExpExecArray;
  const scale = unit === "in" ? 72 : 72 / 25.4;
  return { widthPt: Number(width) * scale, heightPt: Number(height) * scale };
}

test("a 150 dpi PNG export saves an image whose IHDR is the page at that resolution", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);

  await openEditor(page);
  const { widthPt, heightPt } = await pageSizePt(page);
  const expected = {
    width: Math.round((widthPt * DPI) / 72),
    height: Math.round((heightPt * DPI) / 72),
  };

  await openExportDialog(page);
  await page.getByTestId("export-output").selectOption("png");
  await page.getByTestId("export-dpi").selectOption(String(DPI));
  await expect(page.getByTestId("export-summary")).toContainText(
    `${expected.width} × ${expected.height} px`,
  );

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toMatch(/-150dpi\.png$/);
  const bytes = await savedBytes(download);
  expect(pngIhdr(bytes)).toEqual(expected);

  await expect(page.getByTestId("export-done")).toContainText("PNG image at 150 dpi");
  expect(errors).toEqual([]);
});

test("a 150 dpi JPEG export saves a complete FF D8 FF … FF D9 image", async ({ page }) => {
  const errors = collectConsoleErrors(page);

  await openEditor(page);
  const { widthPt, heightPt } = await pageSizePt(page);
  const expected = {
    width: Math.round((widthPt * DPI) / 72),
    height: Math.round((heightPt * DPI) / 72),
  };

  await openExportDialog(page);
  await page.getByTestId("export-output").selectOption("jpeg");
  await page.getByTestId("export-dpi").selectOption(String(DPI));
  await expect(page.getByTestId("export-summary")).toContainText(
    `${expected.width} × ${expected.height} px`,
  );

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toMatch(/-150dpi\.jpg$/);
  const bytes = await savedBytes(download);
  expect(Array.from(bytes.subarray(0, 3))).toEqual([...JPEG_SOI]);
  // A truncated encode would still start with SOI; the end marker proves the encoder finished.
  expect(Array.from(bytes.subarray(-2))).toEqual([...JPEG_EOI]);

  await expect(page.getByTestId("export-done")).toContainText("JPEG image at 150 dpi");
  expect(errors).toEqual([]);
});
