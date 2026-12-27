import { readFile } from "node:fs/promises";

import { expect, type Download, type Locator, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";

import type { StudioTab } from "../../apps/web/src/components/studioRail.js";

/**
 * Shared helpers for the E2E suite.
 *
 * Two classes of failure kept biting the specs, so their fixes live here once rather than in each
 * spec:
 *
 *   - Cold-runner readiness. `font-status`, `page-canvas` and `export-submit` only settle after the
 *     shared font registry resolves. On a cold Windows runner that is the slowest step in the run,
 *     and the 5 s default times out as "element(s) not found". Every wait on them uses the suite's
 *     30 s ceiling.
 *   - Clicking into the clipped pasteboard. The pasteboard is `overflow-hidden`; an object near the
 *     page margin can sit above the visible canvas, so a click at its document position lands on the
 *     toolbar instead. {@link revealObject} pans the object into view first, the same plain-wheel
 *     gesture a user makes.
 *
 * Every helper reads what a user can see — rendered objects, the selection frame, the inspector —
 * never the stores or the command engine.
 */

/** The suite's readiness ceiling for font-gated elements, in ms. */
export const FONT_READY_CEILING_MS = 30_000;

/** How long the export dialog gets to mount after the toolbar click, in ms. */
export const EXPORT_DIALOG_CEILING_MS = 15_000;

/**
 * Parses a Playwright download and returns the saved bytes, its page count plus MediaBox sizes.
 *
 * `bytes` is the file the browser actually saved, so a spec can decode the PDF's own content
 * streams and font resources (see `bold-export.spec.ts`) instead of trusting the DOM.
 */
export async function inspectDownload(download: Download): Promise<{
  suggested: string;
  pageCount: number;
  sizes: { width: number; height: number }[];
  bytes: Uint8Array;
}> {
  const path = await download.path();
  expect(path, "the download should have been saved to a temp path").not.toBeNull();
  const bytes = new Uint8Array(await readFile(path as string));
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return {
    suggested: download.suggestedFilename(),
    pageCount: pdf.getPageCount(),
    sizes: pdf.getPages().map((page) => page.getSize()),
    bytes,
  };
}

/**
 * The suite launches with the startup template picker opted out (issue #220).
 *
 * The picker is on by default, so a plain `/` now opens a modal whose `fixed inset-0` backdrop
 * intercepts every pointer event — exactly the failure `dismissRestorePrompt` documents. Every
 * spec here asserts about the canvas the editor paints, not about the dialog, so they all launch
 * with `?templates=0`. A spec that wants the dialog itself drops this and passes `?templates=1`.
 */
export const STARTUP_PICKER_QUERY = "templates=0";

/** Appends the startup-picker opt-out to a spec's query string, unless it chose for itself. */
export function withStartupPickerOptOut(query: string): string {
  const trimmed = query.trim();
  if (/(^|[?&])templates=/.test(trimmed)) return trimmed;
  if (trimmed.length === 0) return `?${STARTUP_PICKER_QUERY}`;
  return trimmed.startsWith("?")
    ? `${trimmed}&${STARTUP_PICKER_QUERY}`
    : `?${trimmed}&${STARTUP_PICKER_QUERY}`;
}

/**
 * Navigates to the editor and waits for the two cold-runner bottlenecks: the bundled font faces and
 * the first painted page canvas. Both get the suite's 30 s ceiling; the 5 s default reads as a
 * missing element rather than a slow one.
 */
export async function openEditor(page: Page, query = ""): Promise<void> {
  await page.goto(`/${withStartupPickerOptOut(query)}`);
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await expect(page.getByTestId("font-status")).toHaveText(/^Fonts ready: \d+ faces$/, {
    timeout: FONT_READY_CEILING_MS,
  });
  await expect(page.getByTestId("page-canvas").first()).toBeVisible({
    timeout: FONT_READY_CEILING_MS,
  });
}

/**
 * Dismisses the "Recover your last session?" prompt that a reload shows when an autosave draft
 * exists (issue #151). A reload is a fresh start for the editor, but the modal backdrop
 * `z-50 fixed inset-0` intercepts every pointer event on the page, so a spec that reloads to
 * check view state gets `locator.click` timeouts naming the backdrop, not the control it was
 * aiming at. Answers with "No, start fresh", which is the pre-draft state the spec already had.
 */
export async function dismissRestorePrompt(page: Page): Promise<void> {
  const discard = page.getByTestId("restore-discard");
  try {
    await discard.waitFor({ state: "visible", timeout: 3_000 });
    await discard.click();
  } catch {
    // No draft to recover: nothing mounted, nothing to dismiss.
  }
  await expect(page.getByTestId("restore-dialog")).toBeHidden();
}

/** The SVG canvas for one page, scoped so page thumbnails or overlays never match. */
export function pageCanvas(page: Page, pageIndex = 0) {
  return page.locator(
    `[data-testid="page"][data-page-index="${pageIndex}"] [data-testid="page-canvas"]`,
  );
}

/** One rendered page object on a page's canvas. */
export function objectFrame(page: Page, objectId: string, pageIndex = 0) {
  return pageCanvas(page, pageIndex).locator(`[data-object-id="${objectId}"]`);
}

/**
 * A frame's rendered words with every whitespace character removed.
 *
 * `LayoutRun.text` never carries inter-word spaces — the layout model stores a space as the `x`
 * advance to the next run, not as a character (`packages/layout/src/layout.ts`, `LayoutRun.text`).
 * The canvas paints one `<text>` run per word group, so a frame's `textContent` reads
 * `"Welcome,Ada"`, not `"Welcome, Ada"`. Assertions about rendered frame text therefore compare
 * whitespace-insensitively on both sides instead of being rewritten to match the DOM.
 */
export function frameWords(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * Asserts that a text frame renders `expected`'s words, in order.
 *
 * Same retry semantics as `toContainText`, on the suite's font-gated ceiling: a preview frame only
 * paints once the shared font registry resolves, which is the slowest step on a cold runner. The
 * comparison runs through {@link frameWords}, so an expected sentence keeps its spaces.
 */
export async function expectFrameWords(
  locator: Locator,
  expected: string,
  timeout = FONT_READY_CEILING_MS,
): Promise<void> {
  await expect
    .poll(async () => frameWords((await locator.textContent()) ?? ""), { timeout })
    .toContain(frameWords(expected));
}

/** Centre of a rendered object in viewport pixels. */
export async function objectCentre(
  page: Page,
  objectId: string,
  pageIndex = 0,
): Promise<{ x: number; y: number }> {
  const box = await objectFrame(page, objectId, pageIndex).first().boundingBox();
  if (box === null) throw new Error(`object "${objectId}" has no bounding box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** The visible canvas. Everything a spec clicks has to be inside it. */
async function pasteboardBox(
  page: Page,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.getByTestId("pasteboard").boundingBox();
  if (box === null) throw new Error("pasteboard has no bounding box");
  return box;
}

/** How much of the canvas edge an object's click point must clear, in CSS px. */
const CANVAS_MARGIN_PX = 16;

function insideCanvas(
  canvas: { x: number; y: number; width: number; height: number },
  point: { x: number; y: number },
): boolean {
  return (
    point.x >= canvas.x + CANVAS_MARGIN_PX &&
    point.x <= canvas.x + canvas.width - CANVAS_MARGIN_PX &&
    point.y >= canvas.y + CANVAS_MARGIN_PX &&
    point.y <= canvas.y + canvas.height - CANVAS_MARGIN_PX
  );
}

/**
 * Pans the pasteboard by `delta` CSS pixels with a plain-wheel scroll — `Pasteboard` reads a
 * non-ctrl wheel as `panBy(-deltaX, -deltaY)`, the documented pan gesture.
 */
export async function panPasteboard(page: Page, delta: { x: number; y: number }): Promise<void> {
  const canvas = await pasteboardBox(page);
  await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
  await page.mouse.wheel(-delta.x, -delta.y);
}

/**
 * Scrolls the canvas until `objectId`'s centre is on screen, and no-ops when it already is.
 *
 * The pasteboard clips, so an object near a page margin can sit behind the toolbar; a click at its
 * document position would hit the toolbar and select nothing.
 */
export async function revealObject(page: Page, objectId: string, pageIndex = 0): Promise<void> {
  const canvas = await pasteboardBox(page);
  const centre = await objectCentre(page, objectId, pageIndex);
  if (insideCanvas(canvas, centre)) return;

  await panPasteboard(page, {
    x: canvas.x + canvas.width / 2 - centre.x,
    y: canvas.y + canvas.height / 2 - centre.y,
  });
  await expect
    .poll(async () => insideCanvas(canvas, await objectCentre(page, objectId, pageIndex)))
    .toBe(true);
}

/**
 * Clicks an object's box after panning it into view.
 *
 * Objects are hit-tested by box, so a coordinate click anywhere inside selects them. The click is
 * preceded by {@link revealObject} so it always lands inside the clipped pasteboard.
 */
export async function clickObject(page: Page, objectId: string, pageIndex = 0): Promise<void> {
  await revealObject(page, objectId, pageIndex);
  const point = await objectCentre(page, objectId, pageIndex);
  await page.mouse.click(point.x, point.y);
}

/**
 * Opens the one export dialog and waits for it to settle.
 *
 * The dialog cannot enable Export until the shared font registry resolves — the same cold-runner
 * bottleneck the canvas waits on — so `export-submit` gets the 30 s ceiling, after the dialog itself
 * gets 15 s to mount.
 */
export async function openExportDialog(page: Page): Promise<void> {
  await page.getByTestId("export-open").click();
  await expect(page.getByTestId("export-dialog")).toBeVisible({
    timeout: EXPORT_DIALOG_CEILING_MS,
  });
  await expect(page.getByTestId("export-submit")).toBeEnabled({
    timeout: FONT_READY_CEILING_MS,
  });
}

/**
 * Opens one destination of the left Studio rail (#269) and waits for its drawer to show it.
 *
 * The rail is a 48px icon column plus a 220px drawer that shows exactly one destination. The
 * drawer opens on Pages at startup, and a click on the *active* icon collapses it instead of
 * switching — so this reads the tab's `aria-expanded` first and only clicks when the drawer is not
 * already showing that tab. Clicking blind would close the drawer and leave specs waiting on a
 * panel that is not mounted.
 */
export async function openStudioTab(page: Page, tab: StudioTab): Promise<void> {
  const button = page.getByTestId(`rail-tab-${tab}`);
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
  await expect(page.getByTestId("studio-drawer")).toBeVisible();
  await expect(page.getByTestId("studio-drawer")).toHaveAttribute("data-active-tab", tab);
}

/**
 * Opens the Pages destination's page strip: the Pages tab, then its `Pages` sub-switch.
 *
 * Layers and Master Pages no longer sit beside the thumbnails in one stacked column, so a spec that
 * reads page rows has to name the sub-panel it wants rather than assume it is on screen.
 */
export async function openPagesPanel(page: Page): Promise<void> {
  await openStudioTab(page, "pages");
  await page.getByTestId("rail-pages-pages").click();
  await expect(page.getByTestId("rail-pages-pages")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("pages-rail")).toBeVisible();
}

/** Opens the Pages destination's master pages: the Pages tab, then its `Masters` sub-switch. */
export async function openMastersPanel(page: Page): Promise<void> {
  await openStudioTab(page, "pages");
  await page.getByTestId("rail-pages-masters").click();
  await expect(page.getByTestId("rail-pages-masters")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("master-pages-panel")).toBeVisible();
}

/**
 * Opens the top toolbar's `View ▾` popover (#582) and leaves it open.
 *
 * The five view toggles and the Units selector moved in there, so a spec that presses one of them
 * clicks this trigger first. The popover is a disclosure, not a menu: clicking a toggle does not
 * close it, which is why the same open serves several toggles in a row.
 */
export async function openViewMenu(page: Page): Promise<void> {
  const trigger = page.getByTestId("view-menu");
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await expect(page.getByTestId("view-options")).toBeVisible();
}

/**
 * Opens the top toolbar's `Tools ▾` menu (#582) and leaves it open.
 *
 * Find, Check spelling, Keyboard shortcuts and Brand Kit moved behind this trigger. The menu closes
 * itself when an item is chosen, so every activation needs its own call.
 */
export async function openToolsMenu(page: Page): Promise<void> {
  const trigger = page.getByTestId("tools-menu");
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  await expect(page.getByTestId("tools-menu-items")).toBeVisible();
}

/** Collects console errors and uncaught exceptions for the run-wide zero-error invariant. */
export function collectConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  return errors;
}
