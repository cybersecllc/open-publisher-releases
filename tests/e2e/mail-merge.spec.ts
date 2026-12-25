import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test, type Download, type Page } from "@playwright/test";
import { unzipSync } from "fflate";

import { parseDocument, serializeOpub } from "../../packages/core/src/index.js";
import { mergeLetterOpub } from "./fixtures/merge-letter.js";
import {
  clickObject,
  collectConsoleErrors,
  EXPORT_DIALOG_CEILING_MS,
  expectFrameWords,
  FONT_READY_CEILING_MS,
  frameWords,
  inspectDownload,
  objectFrame,
  openEditor,
} from "./helpers.js";
import { undo } from "./editor-harness.js";

/**
 * Mail merge (issue #36), end to end in the real browser.
 *
 * The panel first shipped without a browser spec, so the unit tests covered the engine while
 * nothing proved the wiring: that the toolbar opens the panel, that a real `<input type=file>`
 * import lands the parsed table, that clicking a field edits the *open document's* story, that
 * previewing rides on a copy, and that the all-records export downloads `records × pagesPerRecord`
 * pages.
 *
 * The document is a one-page letter built with the real `@opub/core` writer
 * (`fixtures/merge-letter.ts`) and opened through the normal File → Open path, because the starter
 * document carries no record fields. It has two fields (`FirstName`, `Company`) in two text frames,
 * so the field list and click-to-insert are exercised against a realistic letter.
 *
 * Chromium cannot launch on the current build host (`browserType.launch ... closed`), so CI is what
 * actually runs these; the selectors come from the components (`MailMergePanel`, `ExportDialog`,
 * `PageCanvas`) and the testids the other specs already use.
 */

/** Every record in `fixtures/mail-merge.csv`. */
const RECORDS = 3;
/** Columns in `fixtures/mail-merge.csv`. */
const COLUMNS = 3;
/** Pages in `fixtures/merge-letter.ts` — the pages-per-record factor of the export. */
const PAGES_PER_RECORD = 1;

const CSV_CLEAN = fileURLToPath(new URL("./fixtures/mail-merge.csv", import.meta.url));
const CSV_RAGGED = fileURLToPath(new URL("./fixtures/mail-merge-ragged.csv", import.meta.url));
const CSV_FIVE = fileURLToPath(new URL("./fixtures/mail-merge-five.csv", import.meta.url));

/** A downloaded ZIP's suggested name, entry names, and each entry's first bytes. */
async function inspectZipDownload(download: Download): Promise<{
  suggested: string;
  names: string[];
  headers: string[];
}> {
  const path = await download.path();
  expect(path, "the download should have been saved to a temp path").not.toBeNull();
  const entries = unzipSync(new Uint8Array(await readFile(path as string)));
  const names = Object.keys(entries).sort();
  return {
    suggested: download.suggestedFilename(),
    names,
    headers: names.map((name) =>
      new TextDecoder().decode((entries[name] ?? new Uint8Array()).slice(0, 5)),
    ),
  };
}

/** The main page's rendering of one text frame (the pasteboard canvas, not a rail thumbnail). */
function frameText(page: Page, objectId: string) {
  return objectFrame(page, objectId);
}

/**
 * A one-page `.opub` letter with no merge tokens at all — the document #182's acceptance criterion
 * names ("a document with no pre-existing merge tokens"). Built with the real `@opub/core` writer,
 * like every other fixture, so the bytes are exactly what File → Save would produce.
 */
function plainLetterOpub(): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_plain_letter",
    title: "Plain Letter",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      story_body: {
        id: "story_body",
        paragraphs: [
          {
            id: "body-p1",
            runs: [{ text: "A quiet letter with no merge tokens.", fontSizePt: 12 }],
          },
        ],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            id: "body-frame",
            type: "text",
            x: 54,
            y: 120,
            width: 504,
            height: 160,
            storyId: "story_body",
          },
        ],
      },
    ],
  });
  return Buffer.from(serializeOpub({ document, assets: {} }));
}

/** Opens the merge-letter fixture through File → Open, then waits for the first real paint. */
async function openMergeLetter(page: Page): Promise<void> {
  await openEditor(page);

  await page.getByTestId("file-input").setInputFiles({
    name: "merge-letter.opub",
    mimeType: "application/zip",
    buffer: mergeLetterOpub(),
  });

  await expect(page.getByTestId("document-title")).toHaveText("Merge Letter");
  await expect(page.getByTestId("error-dialog")).toBeHidden();
  // Layout only re-runs once the opened document's fonts resolve; give the paint the same ceiling
  // the shell specs use rather than the 5 s default.
  await expect(frameText(page, "body-frame")).toBeVisible({ timeout: FONT_READY_CEILING_MS });
}

async function openPanel(page: Page): Promise<void> {
  await page.getByTestId("mail-merge-open").click();
  await expect(page.getByTestId("mail-merge-panel")).toBeVisible();
}

async function importCsv(page: Page, path: string): Promise<void> {
  await page.getByTestId("merge-file-input").setInputFiles(path);
}

test("importing a CSV shows the record count, and a ragged row is refused with its line number", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);
  await openPanel(page);

  // Nothing is imported yet: the panel asks for a file instead of showing counts.
  await expect(page.getByTestId("merge-import-summary")).toHaveCount(0);
  await expect(page.getByTestId("merge-export-pdf")).toBeDisabled();

  await importCsv(page, CSV_CLEAN);

  // The summary line under the picker: file name, record count, column count.
  await expect(page.getByTestId("merge-import-summary")).toHaveText(
    `mail-merge.csv · ${RECORDS} records · ${COLUMNS} columns`,
  );
  await expect(page.getByTestId("merge-error")).toHaveCount(0);

  // Every header is offered as a CSV column…
  const headers = page.getByTestId("merge-header");
  await expect(headers).toHaveCount(COLUMNS);
  await expect(headers).toHaveText(["FirstName", "LastName", "Company"]);

  // …and the record count drives the preview and the export buttons.
  await expect(page.getByTestId("merge-preview-record")).toHaveText(`Record 1 of ${RECORDS}`);
  await expect(page.getByTestId("merge-record-label")).toContainText(`1 of ${RECORDS}`);
  await expect(page.getByTestId("merge-export-pdf")).toBeEnabled();

  // A second file with one short row is refused as a whole, and the message names the CSV line.
  await importCsv(page, CSV_RAGGED);
  const error = page.getByTestId("merge-error");
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute("data-code", "ragged-row");
  await expect(error).toHaveAttribute("data-row", "4");
  await expect(error).toHaveText("row 4: the header has 3 columns but this row has 2");
  // The refused import replaces the table rather than keeping stale records around.
  await expect(page.getByTestId("merge-import-summary")).toHaveCount(0);
  await expect(page.getByTestId("merge-export-pdf")).toBeDisabled();

  expect(errors).toEqual([]);
});

test("a field click inserts {{Field}} into the selected frame's story, not just the panel", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);

  // Select the body text frame before the panel opens, so the panel never covers the click target.
  // `clickObject` pans the frame into the clipped pasteboard first, so the click cannot land on the
  // toolbar instead of the canvas.
  const body = frameText(page, "body-frame");
  await clickObject(page, "body-frame");
  await expect(page.getByTestId("inspector-selection-count")).toHaveText("1 object selected");

  await openPanel(page);
  await importCsv(page, CSV_CLEAN);

  // The panel lists the document's own fields, not the CSV's columns: `FirstName` and `Company`
  // come from the letter, while `LastName` only exists in the CSV and is reported as unused.
  const fields = page.getByTestId("merge-field");
  await expect(fields).toHaveCount(2);
  await expect(fields).toHaveText(["{{FirstName}}", "{{Company}}"]);
  await expect(page.getByTestId("merge-warning-csv-only")).toHaveText(
    "“LastName” is in the CSV but this document never uses it.",
  );
  await expect(page.getByTestId("merge-warning-document-only")).toHaveCount(0);

  const before = (await body.textContent()) ?? "";
  expect(before).toContain("{{Company}}");
  expect(before).not.toContain("{{FirstName}}");

  await page.locator('[data-testid="merge-field"][data-field="FirstName"]').click();

  // The token is a real document edit through `UpdateText`, so it renders in the page canvas.
  await expect(page.getByTestId("merge-insert-message")).toContainText(
    "Inserted {{FirstName}} into “story_body”.",
  );
  // Frame text is compared through `expectFrameWords`: the layout stores inter-word gaps as run
  // `x` offsets, so the DOM reads `"withyou.{{FirstName}}"` while the page shows the spaces.
  await expectFrameWords(body, "{{FirstName}}");
  await expectFrameWords(body, "with you.{{FirstName}}");
  // The earlier field is untouched — the insert appends to the story's last paragraph.
  await expectFrameWords(body, "{{Company}}");

  expect(errors).toEqual([]);
});

test("stepping records changes the preview only, never the open document", async ({ page }) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);

  const body = frameText(page, "body-frame");
  const title = frameText(page, "title-frame");
  const documentBodyBefore = (await body.textContent()) ?? "";
  const documentTitleBefore = (await title.textContent()) ?? "";
  expect(documentTitleBefore).toContain("{{FirstName}}");

  await openPanel(page);
  await importCsv(page, CSV_CLEAN);

  // The preview waits for the font registry, then draws the first record's pages.
  const previewPage = page.getByTestId("merge-preview-page").first();
  await expect(previewPage).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expect(page.getByTestId("merge-preview-waiting")).toHaveCount(0);
  await expect(page.getByTestId("merge-preview-record")).toHaveText(`Record 1 of ${RECORDS}`);

  const previewTitle = previewPage.locator('[data-object-id^="title-frame"]');
  const previewBody = previewPage.locator('[data-object-id^="body-frame"]');
  await expectFrameWords(previewTitle, "Welcome, Ada");
  await expectFrameWords(previewBody, "Your order at Analytical Engines");

  // Record 2 is a different person: the rendered preview text changes…
  await page.getByTestId("merge-record-next").click();
  await expect(page.getByTestId("merge-record-label")).toContainText(`2 of ${RECORDS}`);
  await expect(page.getByTestId("merge-preview-record")).toHaveText(`Record 2 of ${RECORDS}`);
  await expectFrameWords(previewTitle, "Welcome, Grace");
  await expectFrameWords(previewBody, "Your order at US Navy");

  // …and stepping back restores record 1.
  await page.getByTestId("merge-record-prev").click();
  await expect(page.getByTestId("merge-preview-record")).toHaveText(`Record 1 of ${RECORDS}`);
  await expectFrameWords(previewTitle, "Welcome, Ada");

  // The open document is not the preview: its unbound tokens are still there, character for
  // character, even after every record has been rendered beside it.
  expect(await title.textContent()).toBe(documentTitleBefore);
  expect(await body.textContent()).toBe(documentBodyBefore);
  await expectFrameWords(title, "{{FirstName}}");
  await expectFrameWords(body, "{{Company}}");

  // Leaving the preview keeps the document as it was and stops drawing preview pages.
  await page.getByTestId("merge-preview-toggle").uncheck();
  await expect(page.getByTestId("merge-preview-page")).toHaveCount(0);
  await expect(page.getByTestId("merge-preview-record")).toHaveCount(0);
  expect(await title.textContent()).toBe(documentTitleBefore);
  expect(await body.textContent()).toBe(documentBodyBefore);
  await expect(page.getByTestId("status-page")).toContainText("Page 1 / 1");

  expect(errors).toEqual([]);
});

test("exporting all records downloads one PDF with records × pagesPerRecord pages", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);
  await openPanel(page);
  await importCsv(page, CSV_CLEAN);

  // The panel's export button is a hand-off: the one export dialog opens already on all records.
  await page.getByTestId("merge-export-pdf").click();
  await expect(page.getByTestId("mail-merge-panel")).toHaveCount(0);
  await expect(page.getByTestId("export-dialog")).toBeVisible({
    timeout: EXPORT_DIALOG_CEILING_MS,
  });
  await expect(page.getByTestId("export-merge-kind")).toHaveValue("pdf");

  // The dialog waits for the shared font registry before the summary and submit settle — the same
  // readiness headroom `export.spec.ts` uses.
  await expect(page.getByTestId("export-merge-summary")).toHaveText(
    `${RECORDS} records × ${PAGES_PER_RECORD} page = ${RECORDS * PAGES_PER_RECORD} PDF pages · merge-letter-merged.pdf`,
  );
  await expect(page.getByTestId("export-submit")).toBeEnabled({
    timeout: FONT_READY_CEILING_MS,
  });

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const download = await downloadPromise;

  const result = await inspectDownload(download);
  expect(result.suggested).toBe("merge-letter-merged.pdf");
  // The contract: one PDF whose page count is records × pagesPerRecord.
  expect(result.pageCount).toBe(RECORDS * PAGES_PER_RECORD);
  expect(result.sizes[0]).toEqual({ width: 612, height: 792 });

  await expect(page.getByTestId("export-done")).toContainText(
    `${RECORDS * PAGES_PER_RECORD} pages`,
  );

  expect(errors).toEqual([]);
});

test("a record range bounds the preview stepper and exports only those records", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);
  await openPanel(page);
  await importCsv(page, CSV_FIVE);

  const previewPage = page.getByTestId("merge-preview-page").first();
  const previewTitle = previewPage.locator('[data-object-id^="title-frame"]');

  // Five records import with the range covering all of them.
  await expect(page.getByTestId("merge-import-summary")).toHaveText(
    "mail-merge-five.csv · 5 records · 3 columns",
  );
  await expect(page.getByTestId("merge-range-start")).toHaveValue("1");
  await expect(page.getByTestId("merge-range-end")).toHaveValue("5");
  await expect(page.getByTestId("merge-range-summary")).toHaveText(
    "All 5 records — preview and export these records.",
  );

  await expect(previewPage).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expectFrameWords(previewTitle, "Welcome, Ada");

  // Narrow the selection: first to records 2–5, then to the acceptance case 2–4.
  await page.getByTestId("merge-range-start").fill("2");
  await expect(page.getByTestId("merge-range-summary")).toHaveText(
    "Records 2–5 of 5 (4 records) — preview and export these records.",
  );
  await expect(page.getByTestId("merge-record-label")).toHaveText("Record 2 of 5");

  await page.getByTestId("merge-range-end").fill("4");
  await expect(page.getByTestId("merge-range-summary")).toHaveText(
    "Records 2–4 of 5 (3 records) — preview and export these records.",
  );

  // The stepper starts at the first selected record and cannot leave the range.
  await expect(page.getByTestId("merge-record-label")).toHaveText("Record 2 of 5");
  await expect(page.getByTestId("merge-preview-record")).toHaveText("Record 2 of 5");
  await expectFrameWords(previewTitle, "Welcome, Grace");
  await expect(page.getByTestId("merge-record-prev")).toBeDisabled();

  await page.getByTestId("merge-record-next").click();
  await expect(page.getByTestId("merge-record-label")).toHaveText("Record 3 of 5");
  await expectFrameWords(previewTitle, "Welcome, Katherine");

  await page.getByTestId("merge-record-next").click();
  await expect(page.getByTestId("merge-record-label")).toHaveText("Record 4 of 5");
  await expectFrameWords(previewTitle, "Welcome, Dorothy");
  await expect(page.getByTestId("merge-record-next")).toBeDisabled();

  // Exporting the selection opens the dialog, which reports three records and names the bundle.
  await page.getByTestId("merge-export-zip").click();
  await expect(page.getByTestId("mail-merge-panel")).toHaveCount(0);
  await expect(page.getByTestId("export-dialog")).toBeVisible({
    timeout: EXPORT_DIALOG_CEILING_MS,
  });
  await expect(page.getByTestId("export-merge-kind")).toHaveValue("zip");
  await expect(page.getByTestId("export-merge-summary")).toHaveText(
    "3 records × 1 page = 3 PDF pages · merge-letter-records.zip",
  );
  await expect(page.getByTestId("export-submit")).toBeEnabled({
    timeout: FONT_READY_CEILING_MS,
  });

  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const zip = await inspectZipDownload(await downloadPromise);

  expect(zip.suggested).toBe("merge-letter-records.zip");
  expect(zip.names).toEqual([
    "merge-letter-record-01.pdf",
    "merge-letter-record-02.pdf",
    "merge-letter-record-03.pdf",
  ]);
  for (const header of zip.headers) expect(header).toBe("%PDF-");
  await expect(page.getByTestId("export-done")).toContainText("3 pages");

  expect(errors).toEqual([]);
});

test("clicking an imported CSV column inserts its token into a document with no merge fields", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openEditor(page);

  // Open a letter that carries no `{{Field}}` tokens at all (#182).
  await page.getByTestId("file-input").setInputFiles({
    name: "plain-letter.opub",
    mimeType: "application/zip",
    buffer: plainLetterOpub(),
  });
  await expect(page.getByTestId("document-title")).toHaveText("Plain Letter");
  await expect(page.getByTestId("error-dialog")).toBeHidden();

  const body = frameText(page, "body-frame");
  await expect(body).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expectFrameWords(body, "A quiet letter with no merge tokens.");

  // Select the body frame before the drawer opens, so the panel never covers the click target.
  await clickObject(page, "body-frame");
  await expect(page.getByTestId("inspector-selection-count")).toHaveText("1 object selected");

  await openPanel(page);
  await importCsv(page, CSV_CLEAN);

  // The CSV imported, but the document binds nothing yet — that is the precondition of the issue.
  await expect(page.getByTestId("merge-import-summary")).toHaveText(
    `mail-merge.csv · ${RECORDS} records · ${COLUMNS} columns`,
  );
  await expect(page.getByTestId("merge-field")).toHaveCount(0);
  await expect(page.getByTestId("merge-warning-csv-only")).toHaveCount(COLUMNS);

  // Every column is a clickable chip carrying the token it will insert.
  const chip = page.locator('[data-testid="merge-header"][data-field="FirstName"]');
  await expect(chip).toBeVisible();
  await expect(chip).toBeEnabled();
  await expect(chip).toHaveAttribute("data-token", "{{FirstName}}");

  const before = (await body.textContent()) ?? "";
  expect(before).not.toContain("{{FirstName}}");

  await chip.click();

  // The click inserted the token into the selected frame's story as one undoable edit…
  await expect(page.getByTestId("merge-insert-message")).toContainText(
    "Inserted {{FirstName}} into “story_body”.",
  );
  // …and the page canvas renders it: the acceptance criterion, visible text rather than state.
  await expectFrameWords(body, "{{FirstName}}");
  await expectFrameWords(body, "no merge tokens.{{FirstName}}");
  // The newly bound field now appears in the document's field list.
  await expect(page.locator('[data-testid="merge-field"][data-field="FirstName"]')).toHaveCount(1);

  // One Ctrl+Z removes the token again, leaving the original sentence intact.
  await undo(page);
  await expect
    .poll(async () => frameWords((await body.textContent()) ?? ""))
    .not.toContain("{{FirstName}}");
  await expectFrameWords(body, "A quiet letter with no merge tokens.");

  expect(errors).toEqual([]);
});

test("the drawer clears the toolbar and the status bar instead of covering them", async ({
  page,
}) => {
  const errors = await collectConsoleErrors(page);
  await openMergeLetter(page);
  await openPanel(page);

  const panel = await page.getByTestId("mail-merge-panel").boundingBox();
  const toolbar = await page.getByTestId("toolbar").boundingBox();
  const status = await page.getByTestId("status-bar").boundingBox();
  expect(panel, "the drawer should have a box").not.toBeNull();
  expect(toolbar, "the toolbar should have a box").not.toBeNull();
  expect(status, "the status bar should have a box").not.toBeNull();

  // The drawer is inset by the chrome heights, so it starts at or below the toolbar's bottom edge
  // and ends at or above the status bar's top edge. 1 px of slack absorbs sub-pixel rounding.
  expect(panel!.y).toBeGreaterThanOrEqual(toolbar!.y + toolbar!.height - 1);
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(status!.y + 1);

  // ...and the bars stay hit-testable under the drawer's own width, which is what the old
  // `inset-y-0` drawer broke (it swallowed their clicks).
  const probeX = panel!.x + panel!.width - 8;
  const hitsChrome = await page.evaluate(
    ({ x, toolbarY, statusY }) => {
      const at = (y: number) =>
        document
          .elementFromPoint(x, y)
          ?.closest('[data-testid="toolbar"],[data-testid="status-bar"]') !== null;
      return { toolbar: at(toolbarY), status: at(statusY) };
    },
    {
      x: probeX,
      toolbarY: toolbar!.y + toolbar!.height / 2,
      statusY: status!.y + status!.height / 2,
    },
  );
  expect(hitsChrome.toolbar).toBe(true);
  expect(hitsChrome.status).toBe(true);

  expect(errors).toEqual([]);
});
