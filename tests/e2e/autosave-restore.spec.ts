import { expect, test, type Page } from "@playwright/test";

import {
  deserializeOpub,
  parseDocument,
  serializeOpub,
  sha256Hex,
  type Document,
} from "../../packages/core/src/index.js";
import {
  collectConsoleErrors,
  FONT_READY_CEILING_MS,
  frameWords,
  openEditor,
  pageCanvas,
} from "./helpers.js";

/**
 * Autosave + crash-recovery hardening (issue #653).
 *
 * The user promise is not "a snapshot exists somewhere" — it is that killing the editor mid-edit
 * and relaunching brings the work back, including embedded assets and the original page count,
 * while a clean save-and-close leaves nothing stale to restore, and 200 edits do not grow the
 * store without bound. Each rule is asserted against a real IndexedDB-backed page:
 *
 *   - kill: the page is closed with `runBeforeUnload: false` (no beforeunload cooperation) after
 *     the status-bar autosave marker (`autosave-status`) reports the write; a new page in the same
 *     browser context is the relaunch (same IndexedDB, fresh in-memory stores and module state).
 *   - restore: the prompt is addressed as `role="alertdialog"` with its visible title as the
 *     accessible name, accepts keyboard focus and is answered with Enter rather than a click.
 *   - bounded store: one IndexedDB slot (`current`) holds one record whose measured byte size stays
 *     flat across 200 edits; the measured numbers ride the failure message.
 *   - clean close: a saved document clears the slot and a relaunch shows no restore prompt.
 */

/** An 8 × 8 solid PNG, built with zlib so the fixture is a real image the browser can decode. */
const SEED_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";
const SEED_PNG = new Uint8Array(Buffer.from(SEED_PNG_BASE64, "base64"));

const SEED_TITLE = "Seeded Autosave Doc";
const SEED_EDIT = "CRASH-EDIT-653";
const AUTOSAVE_DB = "opub-autosave";
const AUTOSAVE_STORE = "autosave";
const AUTOSAVE_KEY = "current";

/**
 * A two-page seeded `.opub` with a text frame and an embedded PNG asset, written by the real
 * `@opub/core` serialiser so the container (including the asset digest) is what the editor reads.
 */
function seededOpub(): Buffer {
  const document = parseDocument({
    schemaVersion: 1,
    id: "doc_653_seed",
    title: SEED_TITLE,
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      seed_story: {
        id: "seed_story",
        paragraphs: [
          {
            id: "seed-p1",
            runs: [{ text: "Autosave baseline 653", fontSizePt: 14 }],
          },
        ],
      },
    },
    pages: [
      {
        id: "page_1",
        objects: [
          {
            id: "seed-body-frame",
            type: "text",
            x: 72,
            y: 72,
            width: 468,
            height: 120,
            storyId: "seed_story",
          },
          {
            id: "seed-image",
            type: "image",
            x: 72,
            y: 240,
            width: 180,
            height: 120,
            assetId: "asset_seed",
            fit: "cover",
          },
        ],
      },
      { id: "page_2", objects: [] },
    ],
    assets: {
      asset_seed: {
        id: "asset_seed",
        filename: "seed-photo.png",
        mimeType: "image/png",
        widthPx: 8,
        heightPx: 8,
        sha256: sha256Hex(SEED_PNG),
      },
    },
  });
  return Buffer.from(serializeOpub({ document, assets: { asset_seed: SEED_PNG } }));
}

async function openSeededDocument(page: Page): Promise<void> {
  await openEditor(page);
  await page
    .getByTestId("file-input")
    .setInputFiles({ name: "seeded.opub", mimeType: "application/zip", buffer: seededOpub() });
  await expect(page.getByTestId("document-title")).toHaveText(SEED_TITLE);
  await expect(page.getByTestId("status-page")).toContainText("Page 1 / 2");
  await expect(page.getByTestId("error-dialog")).toBeHidden();
}

/** Double-clicks a page-owned text frame to enter inline editing (clamped inside the pasteboard). */
async function enterTextFrame(page: Page, objectId: string): Promise<void> {
  const frame = pageCanvas(page, 0).locator(`[data-object-id="${objectId}"]`);
  await expect(frame).toHaveCount(1);
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  const clip = await page.getByTestId("pasteboard").boundingBox();
  expect(clip).not.toBeNull();
  const x = Math.min(
    Math.max((box?.x ?? 0) + (box?.width ?? 0) / 2, clip!.x + 2),
    clip!.x + clip!.width - 2,
  );
  const y = Math.min(
    Math.max((box?.y ?? 0) + Math.min((box?.height ?? 0) / 2, 8), clip!.y + 2),
    clip!.y + clip!.height - 2,
  );
  await page.mouse.dblclick(x, y);
}

/** Selects a page-owned object with one click without double-clicking into its text editor. */
async function selectObject(page: Page, objectId: string): Promise<void> {
  const frame = pageCanvas(page, 0).locator(`[data-object-id="${objectId}"]`);
  await expect(frame).toHaveCount(1);
  const box = await frame.boundingBox();
  expect(box).not.toBeNull();
  const clip = await page.getByTestId("pasteboard").boundingBox();
  expect(clip).not.toBeNull();
  const x = Math.min(
    Math.max((box?.x ?? 0) + (box?.width ?? 0) / 2, clip!.x + 2),
    clip!.x + clip!.width - 2,
  );
  const y = Math.min(
    Math.max((box?.y ?? 0) + (box?.height ?? 0) / 2, clip!.y + 2),
    clip!.y + clip!.height - 2,
  );
  await page.mouse.click(x, y);
  await expect(page.getByTestId("selection-box")).toBeVisible();
}

/** Saves through File → Save and returns the downloaded archive bytes. */
async function saveThroughMenu(page: Page): Promise<Uint8Array> {
  await page.getByTestId("file-menu").click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("file-save").click();
  const download = await downloadPromise;
  const path = await download.path();
  expect(path, "the save download should have a temp path").not.toBeNull();
  const { readFile } = await import("node:fs/promises");
  return new Uint8Array(await readFile(path as string));
}

/** Every run's text in a story, joined in order. */
function storyText(document: Document, storyId: string): string {
  return (document.stories[storyId]?.paragraphs ?? [])
    .flatMap((paragraph) => paragraph.runs)
    .map((run) => run.text)
    .join("");
}

interface StoreSnapshot {
  present: boolean;
  keys: string[];
  recordCount: number;
  savedAtIso: string | null;
  documentBytes: number;
  assetBytes: number;
  assetCount: number;
  storeBytes: number;
}

/**
 * Reads the real IndexedDB autosave store from the page and measures its size: the UTF-8 length of
 * the serialised document plus every asset byte array plus the envelope fields. Returned numbers
 * are what the bounded-store assertion reports on failure.
 */
async function readAutosaveStore(page: Page): Promise<StoreSnapshot> {
  return page.evaluate(
    async ({ dbName, storeName, key }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(dbName);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction(storeName, "readonly");
          const store = transaction.objectStore(storeName);
          const keysRequest = store.getAllKeys();
          const countRequest = store.count();
          const recordRequest = store.get(key);
          transaction.onerror = () => reject(transaction.error);
          transaction.oncomplete = () => {
            const keys = (keysRequest.result as string[]).map(String).sort();
            const record = recordRequest.result as
              | {
                  savedAtIso?: string;
                  document?: unknown;
                  assets?: Record<string, Uint8Array>;
                }
              | undefined;
            if (record === undefined) {
              resolve({
                present: false,
                keys,
                recordCount: countRequest.result,
                savedAtIso: null,
                documentBytes: 0,
                assetBytes: 0,
                assetCount: 0,
                storeBytes: 0,
              });
              return;
            }
            const encoder = new TextEncoder();
            const documentBytes = encoder.encode(JSON.stringify(record.document ?? null)).length;
            let assetBytes = 0;
            let assetCount = 0;
            for (const bytes of Object.values(record.assets ?? {})) {
              assetCount += 1;
              assetBytes += bytes.byteLength;
            }
            const envelopeBytes = encoder.encode(
              JSON.stringify({
                schemaVersion: 1,
                key,
                savedAtIso: record.savedAtIso ?? "",
              }),
            ).length;
            resolve({
              present: true,
              keys,
              recordCount: countRequest.result,
              savedAtIso: record.savedAtIso ?? null,
              documentBytes,
              assetBytes,
              assetCount,
              storeBytes: documentBytes + assetBytes + envelopeBytes,
            });
          };
        });
      } finally {
        database.close();
      }
    },
    { dbName: AUTOSAVE_DB, storeName: AUTOSAVE_STORE, key: AUTOSAVE_KEY },
  );
}

test("a killed page restores the autosaved edit, page count and embedded asset", async ({
  page,
  context,
}) => {
  const errors = collectConsoleErrors(page);
  await openSeededDocument(page);

  // (b) Known edit: type a marker into the seeded text frame and commit with Escape.
  await enterTextFrame(page, "seed-body-frame");
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await page.keyboard.type(SEED_EDIT);
  await expect(input).toHaveValue(new RegExp(SEED_EDIT));
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);

  // (c) The visible autosave marker only appears after the debounced IndexedDB write completes.
  await expect(page.getByTestId("autosave-status")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("autosave-status")).toContainText("Autosaved");

  // (d) Kill without cooperation: `runBeforeUnload: false` skips the beforeunload guard, and the
  // next page in the same browser context is the relaunch (fresh module state, same IndexedDB).
  await page.close({ runBeforeUnload: false });
  const relaunched = await context.newPage();
  await openEditor(relaunched);

  // (e) The restore prompt is named for assistive tech and reachable from the keyboard.
  const dialog = relaunched.getByRole("alertdialog", { name: "Recover your last session?" });
  await expect(dialog).toBeVisible({ timeout: FONT_READY_CEILING_MS });
  await expect(relaunched.getByTestId("restore-dialog-message")).toContainText(SEED_TITLE);
  await expect(relaunched.getByTestId("restore-dialog-message")).toContainText("2 pages");

  const accept = relaunched.getByTestId("restore-accept");
  const discard = relaunched.getByTestId("restore-discard");
  await expect(accept).toBeFocused();
  await relaunched.keyboard.press("Tab");
  await expect(discard).toBeFocused();
  await relaunched.keyboard.press("Shift+Tab");
  await expect(accept).toBeFocused();
  // Keyboard activation, not a mouse click: Enter on the focused Restore button applies the draft.
  await relaunched.keyboard.press("Enter");
  await expect(dialog).toBeHidden();

  // The restored document carries the edit, the original two pages and the embedded image.
  await expect(relaunched.getByTestId("document-title")).toHaveText(SEED_TITLE);
  await expect(relaunched.getByTestId("status-page")).toContainText("Page 1 / 2");
  const restoredFrame = pageCanvas(relaunched, 0).locator('[data-object-id="seed-body-frame"]');
  await expect
    .poll(async () => frameWords((await restoredFrame.textContent()) ?? ""), {
      timeout: FONT_READY_CEILING_MS,
    })
    .toContain(frameWords(SEED_EDIT));
  await expect(
    pageCanvas(relaunched, 0).locator('[data-testid="image-frame"][data-asset-id="asset_seed"]'),
  ).toHaveCount(1);

  // Saving the restored document proves the asset bytes came back too: `serializeOpub` refuses a
  // declared asset whose bytes are missing, and the downloaded container carries the same digest.
  const saved = deserializeOpub(await saveThroughMenu(relaunched));
  expect(saved.document.pages).toHaveLength(2);
  expect(storyText(saved.document, "seed_story")).toContain(SEED_EDIT);
  expect(saved.document.assets.asset_seed).toBeDefined();
  expect(saved.assets.asset_seed).toEqual(SEED_PNG);
  expect(saved.document.assets.asset_seed?.sha256).toBe(sha256Hex(SEED_PNG));

  expect(errors).toEqual([]);
});

test("a clean save-and-close leaves no stale draft to restore", async ({ page, context }) => {
  await openSeededDocument(page);

  // An edit creates a real autosave draft first, so the negative half is not vacuous.
  await page.getByTestId("page-add").click();
  await expect(page.getByTestId("status-page")).toContainText("Page 2 / 3");
  await expect(page.getByTestId("autosave-status")).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await readAutosaveStore(page)).present).toBe(true);

  // Save through the File menu: an explicit save supersedes the draft and clears the slot.
  const saved = deserializeOpub(await saveThroughMenu(page));
  expect(saved.document.pages).toHaveLength(3);
  await expect(page.getByTestId("autosave-status")).toBeHidden();
  await expect
    .poll(async () => (await readAutosaveStore(page)).present, { timeout: 10_000 })
    .toBe(false);

  // Relaunch in the same browser context (same IndexedDB). Wait past the debounced probe window
  // and assert the prompt never appears — an absent dialog is asserted, not assumed.
  await page.close({ runBeforeUnload: false });
  const relaunched = await context.newPage();
  await openEditor(relaunched);
  await relaunched.waitForTimeout(1_500);
  await expect(relaunched.getByTestId("restore-dialog")).toHaveCount(0);
  await expect(relaunched.getByTestId("document-title")).toHaveText("Untitled");
  expect((await readAutosaveStore(relaunched)).present).toBe(false);
});

test("200 edits keep the autosave store at one bounded single-slot record", async ({ page }) => {
  await openSeededDocument(page);
  await selectObject(page, "seed-body-frame");

  // Baseline snapshot: one nudge, then wait for the visible marker to confirm the write landed.
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("autosave-status")).toBeVisible({ timeout: 15_000 });
  const before = await readAutosaveStore(page);
  expect(before.present).toBe(true);

  // 200 real edits through the document store, each a command that schedules an autosave write.
  for (let index = 0; index < 200; index += 1) {
    await page.keyboard.press("ArrowRight");
  }

  // Wait for the write that follows the last edit: the stored timestamp must advance.
  await expect
    .poll(async () => (await readAutosaveStore(page)).savedAtIso, { timeout: 20_000 })
    .not.toBe(before.savedAtIso);
  const after = await readAutosaveStore(page);

  const measured =
    `autosave store after 200 edits: keys=${JSON.stringify(after.keys)} ` +
    `records=${after.recordCount} bytes=${after.storeBytes} ` +
    `(document=${after.documentBytes} + assets=${after.assetBytes} across ${after.assetCount} asset(s)); ` +
    `baseline bytes=${before.storeBytes} ` +
    `(document=${before.documentBytes} + assets=${before.assetBytes}); ` +
    `200 copies would have been ~${before.storeBytes * 200} bytes`;

  // Log the measured numbers so a passing run still records what "bounded" was measured against.
  console.log(measured);

  // One slot, one record — not an append-only history of 200 snapshots.
  expect(after.keys, measured).toEqual([AUTOSAVE_KEY]);
  expect(after.recordCount, measured).toBe(1);
  // The record size is flat: the nudge only changes a coordinate's digits, not the payload shape.
  expect(after.storeBytes, measured).toBeLessThanOrEqual(before.storeBytes + 1_024);
  expect(after.storeBytes, measured).toBeLessThan(before.storeBytes * 2);
  expect(after.assetBytes, measured).toBe(before.assetBytes);
});
