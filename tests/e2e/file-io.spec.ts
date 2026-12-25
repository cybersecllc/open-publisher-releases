import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";
import { zipSync, strToU8 } from "fflate";

import { deserializeOpub, parseDocument, serializeOpub } from "../../packages/core/src/index.js";
import { openEditor } from "./helpers";

/**
 * `.opub` file I/O (issue #31): save through the File menu, open through the picker and by
 * drag-and-drop, the plain-language rejection dialog, and autosave/crash recovery across a reload.
 *
 * Fixtures are built with the real `@opub/core` writer, so these tests exercise the same container
 * the editor produces — no hand-rolled ZIP bytes apart from the deliberately broken cases.
 */

/** A one-page .opub archive with the given title and no assets. */
function customOpub(title: string): Buffer {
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

/** A container whose manifest claims formatVersion 2 — well-formed ZIP, unsupported format. */
function futureVersionOpub(): Buffer {
  return Buffer.from(
    zipSync({
      "manifest.json": strToU8(
        JSON.stringify({
          formatVersion: 2,
          appVersion: "9.9.9",
          createdIso: "2030-01-01T00:00:00.000Z",
          modifiedIso: "2030-01-01T00:00:00.000Z",
        }),
      ),
      "document.json": strToU8("{}"),
    }),
  );
}

async function openFile(page: Page, name: string, bytes: Buffer) {
  await page
    .getByTestId("file-input")
    .setInputFiles({ name, mimeType: "application/zip", buffer: bytes });
}

async function saveDocument(page: Page) {
  await page.getByTestId("file-menu").click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("file-save").click();
  return downloadPromise;
}

test("File → Save downloads a valid .opub named after the document title", async ({
  page,
  browser,
}) => {
  // Saving before the shared font registry resolves cut the download off mid-stream on a cold
  // runner ("End of central directory record signature not found" — a truncated ZIP). The editor is
  // only ready to serialise once the canvas has painted, so wait for that first.
  await openEditor(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  const download = await saveDocument(page);
  expect(download.suggestedFilename()).toBe("Untitled.opub");

  const path = await download.path();
  expect(path).not.toBeNull();
  const bytes = new Uint8Array(await readFile(path!));
  const opened = deserializeOpub(bytes);
  expect(opened.document.title).toBe("Untitled");
  expect(opened.document.pages.length).toBeGreaterThanOrEqual(1);
  expect(opened.manifest.formatVersion).toBe(1);

  // Guard row 26: the bytes saved from the editor must round-trip through the file dialog. Reopen
  // them in a fresh browser context — its own IndexedDB and no in-memory state shared with the
  // saving page — then save again from that restored editor and deep-compare the document. The
  // second file is the reopened editor's document read back out through the same serialiser; the
  // first `opened.document` is what was on screen when File → Save ran.
  const before = opened.document;
  const fresh = await browser.newContext();
  try {
    const reopened = await fresh.newPage();
    await reopened.goto(page.url());
    await openFile(reopened, "Untitled.opub", Buffer.from(bytes));
    await expect(reopened.getByTestId("document-title")).toHaveText("Untitled");
    await expect(reopened.getByTestId("error-dialog")).toBeHidden();

    const restoredDownload = await saveDocument(reopened);
    const restoredPath = await restoredDownload.path();
    expect(restoredPath).not.toBeNull();
    const restored = deserializeOpub(new Uint8Array(await readFile(restoredPath!)));
    expect(restored.document).toEqual(before);
  } finally {
    await fresh.close();
  }
});

test("opening an .opub through the picker replaces the document", async ({ page }) => {
  await page.goto("/?templates=0");
  await openFile(page, "field-notes.opub", customOpub("Field Notes"));

  await expect(page.getByTestId("document-title")).toHaveText("Field Notes");
  await expect(page.getByTestId("status-page")).toContainText("Page 1 / 1");
  await expect(page.getByTestId("error-dialog")).toBeHidden();
  await expect(page.getByTestId("restore-dialog")).toBeHidden();
});

test("dropping an .opub anywhere in the window opens it", async ({ page }) => {
  await page.goto("/?templates=0");
  const base64 = customOpub("Dropped Notes").toString("base64");

  await page.evaluate((payload) => {
    const raw = atob(payload);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const file = new File([bytes], "dropped.opub", { type: "application/zip" });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    window.dispatchEvent(new DragEvent("dragenter", { dataTransfer, bubbles: true }));
    window.dispatchEvent(new DragEvent("dragover", { dataTransfer, bubbles: true }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  }, base64);

  await expect(page.getByTestId("document-title")).toHaveText("Dropped Notes");
  await expect(page.getByTestId("file-drop-overlay")).toBeHidden();
});

test("a file that is not a ZIP shows a plain-language dialog and keeps the document", async ({
  page,
}) => {
  await page.goto("/?templates=0");
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  await openFile(page, "holiday-photos.opub", Buffer.from("this is definitely not a zip archive"));

  const dialog = page.getByTestId("error-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("error-dialog-title")).toHaveText(
    "This isn’t a readable .opub file",
  );
  await expect(page.getByTestId("error-dialog-message")).toContainText("“holiday-photos.opub”");
  // The raw container error is available, but tucked behind the details disclosure.
  await expect(page.getByTestId("error-dialog-details")).toContainText("Code: unreadable-zip");
  await expect(page.getByTestId("error-dialog-details")).toContainText("File: holiday-photos.opub");

  // The working document is untouched: same title, still on page 1 of 1.
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
  await expect(page.getByTestId("status-page")).toContainText("Page 1 / 1");

  await page.getByTestId("error-dialog-close").click();
  await expect(dialog).toBeHidden();
});

test("a newer .opub format is named as the problem, not as corruption", async ({ page }) => {
  await page.goto("/?templates=0");
  await openFile(page, "from-the-future.opub", futureVersionOpub());

  await expect(page.getByTestId("error-dialog-title")).toHaveText(
    "This .opub file is from a newer version",
  );
  await expect(page.getByTestId("error-dialog-message")).toContainText(
    "“from-the-future.opub” was saved in a newer .opub format",
  );
  await expect(page.getByTestId("error-dialog-details")).toContainText(
    "Code: unsupported-format-version",
  );
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
});

test("an autosaved session is offered for recovery after a reload", async ({ page }) => {
  await page.goto("/?templates=0");
  await openFile(page, "recovered.opub", customOpub("Recovered Draft"));
  await expect(page.getByTestId("document-title")).toHaveText("Recovered Draft");

  // An autosave snapshot follows a real edit, not a mount or an open (#238): an untouched
  // document is already safe on disk, so snapshotting it would produce exactly the false
  // "Restore autosaved document" prompt that issue removed.
  await page.getByTestId("page-add").click();

  // Autosave is debounced (800 ms); wait past the quiet period before killing the page.
  await page.waitForTimeout(1500);
  await page.reload();

  const prompt = page.getByTestId("restore-dialog");
  await expect(prompt).toBeVisible();
  await expect(page.getByTestId("restore-dialog-message")).toContainText("Recovered Draft");
  // The fresh page starts on the starter document until the user says yes.
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  await page.getByTestId("restore-accept").click();
  await expect(prompt).toBeHidden();
  await expect(page.getByTestId("document-title")).toHaveText("Recovered Draft");
});

test("declining recovery keeps the fresh document and clears the offer", async ({ page }) => {
  await page.goto("/?templates=0");
  await openFile(page, "discarded.opub", customOpub("Discarded Draft"));
  // Same as above: the snapshot needs an edit to exist (#238).
  await page.getByTestId("page-add").click();
  await page.waitForTimeout(1500);
  await page.reload();

  await expect(page.getByTestId("restore-dialog")).toBeVisible();
  await page.getByTestId("restore-discard").click();
  await expect(page.getByTestId("restore-dialog")).toBeHidden();
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
});

/**
 * The desktop shell's own open path (issue #38, M6-GATE row 6): the OS hands the app a bare path
 * — an Explorer double-click on an associated `.opub`, a command-line argument, or the cold-start
 * queue — and `bridge.js` announces it. There is no file input in that flow, no dialog, and the
 * bytes come from `read_document`, so this exercises the association wiring end to end.
 *
 * The bridge is injected before the app bundle runs, which is the real ordering: `sync-web.mjs`
 * appends `bridge.js` after the app's module script, so the bridge exists by the time the I/O
 * layer mounts. `__handOver` stands in for the shell's `opub://open-path` announce.
 */
function installFakeDesktopBridge(payload: number[]) {
  const listeners = new Set<(path: string) => void>();
  (window as unknown as { opubDesktop: unknown }).opubDesktop = {
    isDesktop: true,
    currentPath: null,
    open: async () => null,
    saveAs: async () => null,
    savePdfAs: async () => null,
    readDocument: async (path: string) => {
      // Only the associated path is readable; anything else fails like a deleted file.
      if (path.endsWith("handed-over.opub")) return new Uint8Array(payload);
      throw new Error(`no such file: ${path}`);
    },
    writeDocument: async () => undefined,
    onOpen: (callback: (path: string) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  (window as unknown as { __handOver: (path: string) => void }).__handOver = (path: string) => {
    for (const callback of listeners) callback(path);
  };
}

test("a .opub handed over by the desktop shell opens without a dialog", async ({ page }) => {
  await page.addInitScript(installFakeDesktopBridge, [...customOpub("Handed Over")]);
  await openEditor(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  await page.evaluate(() =>
    (window as unknown as { __handOver: (path: string) => void }).__handOver(
      "C:\\Users\\ada\\Documents\\handed-over.opub",
    ),
  );

  await expect(page.getByTestId("document-title")).toHaveText("Handed Over");
  await expect(page.getByTestId("status-page")).toContainText("Page 1 / 1");
  await expect(page.getByTestId("error-dialog")).toBeHidden();
});

test("a hand-off pointing at an unreadable file reports the file and keeps the document", async ({
  page,
}) => {
  await page.addInitScript(installFakeDesktopBridge, [...customOpub("Handed Over")]);
  await openEditor(page);
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");

  await page.evaluate(() =>
    (window as unknown as { __handOver: (path: string) => void }).__handOver(
      "C:\\Users\\ada\\Documents\\missing.opub",
    ),
  );

  const dialog = page.getByTestId("error-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("error-dialog-message")).toContainText("“missing.opub”");
  await expect(page.getByTestId("document-title")).toHaveText("Untitled");
});
